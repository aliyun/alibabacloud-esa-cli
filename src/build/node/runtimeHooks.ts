import fs from 'node:fs';
import path from 'node:path';

export const RUNTIME_HOOKS_FILE = '__efc_runtime-hooks.cjs';
export const RUNTIME_BOOTSTRAP_FILE = '__efc_runtime-bootstrap.mjs';
export const RUNTIME_ENTRYPOINT: readonly string[] = [
  'node',
  RUNTIME_BOOTSTRAP_FILE
];

export const RUNTIME_HOOKS_SOURCE = String.raw`'use strict';
// 有空闲名额时将 console 记录立即 POST 到 execd 的 /function-logs，超额或发送失败时丢弃记录。
// 只使用 Node 内置模块；任何异常都不能影响用户应用。
// 固定发往本机 execd；仅从 ESA_EFC_FUNCTION_LOG_KEY 读取日志密钥。

const STATE_KEY = Symbol.for('esa.runtime-log');
const PCG_KEY = Symbol.for('pcg.efc.observability');
const LOG_HOST = '127.0.0.1';
const LOG_PORT = 44772;
const LOG_PATH = '/function-logs';
const LOG_MAX_BYTES = 32 * 1024;
const BODY_MAX_BYTES = 64 * 1024;
const SEND_TIMEOUT_MS = 5000;
const MAX_IN_FLIGHT_REQUESTS = 32;
const LEVELS = {
  log: 'INFO',
  info: 'INFO',
  dir: 'INFO',
  debug: 'DEBUG',
  warn: 'WARNING',
  error: 'ERROR'
};
const INSPECT_OPTIONS = {
  customInspect: false,
  getters: false,
  depth: 2,
  maxArrayLength: 100,
  maxStringLength: 8192,
  breakLength: Infinity,
  colors: false
};

const state = globalThis[STATE_KEY] || (globalThis[STATE_KEY] = {});

// 没有可用于 Header 的日志密钥时不安装，不改用户应用。
function readLogKey() {
  const key = process.env.ESA_EFC_FUNCTION_LOG_KEY || '';
  return /^[\x21-\x7e]{1,4096}$/.test(key) ? key : '';
}

function newId() {
  return require('node:crypto').randomUUID().replace(/-/g, '');
}

function validTraceId(value) {
  return (
    typeof value === 'string' &&
    /^[\x21-\x7e]{1,128}$/.test(value) &&
    !/[\/\\]/.test(value)
  );
}

function readHost(value) {
  if (typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= 253 && !value.includes('/')) {
    return value;
  }
  return '';
}

function readPath(url) {
  if (typeof url !== 'string') {
    return '';
  }
  // absolute-form 请求只保留 pathname，不上传域名、查询参数和片段。
  if (/^https?:\/\//i.test(url)) {
    try {
      url = new (require('node:url').URL)(url).pathname;
    } catch {
      return '';
    }
  }
  if (!url.startsWith('/')) {
    return '';
  }
  const cut = url.search(/[?#]/);
  return truncateLog(cut === -1 ? url : url.slice(0, cut), 2048);
}

function truncateLog(text, max) {
  if (Buffer.byteLength(text) <= max) {
    return text;
  }
  // 每个字符至少 1 字节，先按字符数截取，避免对超长文本整体编码。
  let head = text.slice(0, max);
  const last = head.charCodeAt(head.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    head = head.slice(0, -1);
  }
  const buf = Buffer.from(head);
  if (buf.length <= max) {
    return head;
  }
  let end = max;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end--;
  }
  return buf.subarray(0, end).toString();
}

// log 先截到 32KiB；JSON 转义后请求体仍超过 64KiB 时，把 log 上限减半重试。
function encodeBody(record) {
  let limit = LOG_MAX_BYTES;
  for (;;) {
    const body = Buffer.from(JSON.stringify({ ...record, log: truncateLog(record.log, limit) }));
    if (body.length <= BODY_MAX_BYTES) {
      return body;
    }
    if (limit === 0) {
      return null;
    }
    limit = Math.floor(limit / 2);
  }
}

function install() {
  if (state.installed) {
    return;
  }
  const key = readLogKey();
  if (!key) {
    return;
  }
  const http = require('node:http');
  const util = require('node:util');
  const { AsyncLocalStorage } = require('node:async_hooks');
  // 安装时取下原始 request，避免用户替换 http.request 后影响上传。
  const request = http.request;
  const requests = new AsyncLocalStorage();
  const delivering = new AsyncLocalStorage();
  // 每个进程的请求外日志共用一个 ID，子进程会生成自己的 ID。
  const startupId = 'startup-' + newId();
  let busy = false;
  let inFlight = 0;

  function inspect(value) {
    try {
      return util.inspect(value, INSPECT_OPTIONS);
    } catch {
      return '[uninspectable]';
    }
  }

  function toText(value) {
    if (typeof value === 'string') {
      return value;
    }
    if (typeof value === 'bigint') {
      return String(value) + 'n';
    }
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
      return String(value);
    }
    return inspect(value);
  }

  function toNumber(value, kind) {
    if (typeof value === 'bigint') {
      return String(value) + 'n';
    }
    if (typeof value === 'symbol' || (value !== null && typeof value === 'object') || typeof value === 'function') {
      return 'NaN';
    }
    if (kind === 'd') {
      return String(Number(value));
    }
    return String(kind === 'i' ? parseInt(value, 10) : parseFloat(value));
  }

  function toJson(value) {
    if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
      return inspect(value);
    }
    try {
      const text = JSON.stringify(value);
      return text === undefined ? 'undefined' : text;
    } catch {
      return inspect(value);
    }
  }

  // 只对 primitive 做占位符转换；对象一律走安全 inspect，不执行 toJSON/toString/valueOf。
  function formatArgs(args) {
    if (args.length === 0) {
      return '';
    }
    if (typeof args[0] !== 'string') {
      return args.map(toText).join(' ');
    }
    if (args.length === 1) {
      return args[0];
    }
    let index = 1;
    let text = args[0].replace(/%[sdifjoOc%]/g, (token) => {
      if (token === '%%') {
        return '%';
      }
      if (index >= args.length) {
        return token;
      }
      const value = args[index++];
      const kind = token[1];
      if (kind === 's') {
        return toText(value);
      }
      if (kind === 'd' || kind === 'i' || kind === 'f') {
        return toNumber(value, kind);
      }
      if (kind === 'j') {
        return toJson(value);
      }
      if (kind === 'c') {
        return '';
      }
      return inspect(value);
    });
    while (index < args.length) {
      text += ' ' + toText(args[index++]);
    }
    return text;
  }

  function pcgTraceId() {
    try {
      const pcg = globalThis[PCG_KEY];
      if (!pcg || typeof pcg.getEfcTraceId !== 'function') {
        return '';
      }
      const value = pcg.getEfcTraceId();
      return validTraceId(value) ? value : '';
    } catch {
      // PCG 不可用时仍可使用入站 Trace 或本地生成的 ID。
      return '';
    }
  }

  // 每条记录单独一个请求；不读响应内容，不重试，错误和超时都直接丢弃。
  function send(record) {
    const body = encodeBody(record);
    if (!body) {
      return;
    }
    let req;
    let settled = false;
    // 总 deadline 覆盖连接建立和持续响应，不由 socket 活动刷新。
    const timer = setTimeout(abort, SEND_TIMEOUT_MS);
    timer.unref();
    inFlight += 1;
    function finish() {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
    }
    function release() {
      finish();
      inFlight -= 1;
    }
    function abort() {
      if (settled) {
        return;
      }
      finish();
      try {
        if (req) {
          req.destroy();
        }
      } catch {
        // 日志请求的清理异常不影响应用。
      }
    }
    try {
      req = request({
        host: LOG_HOST,
        port: LOG_PORT,
        path: LOG_PATH,
        method: 'POST',
        agent: false,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': body.length,
          'X-EFC-Function-Log-Key': key
        }
      }, (res) => {
        res.once('end', finish);
        res.once('aborted', abort);
        res.once('close', abort);
        res.on('error', abort);
        res.resume();
      });
      // 超时或错误触发销毁后，等请求真正关闭再让出名额。
      req.once('close', release);
      req.on('error', abort);
      req.end(body);
    } catch {
      abort();
      if (!req) {
        release();
      }
    }
  }

  // 发送期间产生的 console（包括发送请求的异步回调）不再采集，避免递归。
  function deliver(record) {
    delivering.run(true, () => {
      try {
        send(record);
      } catch {
        // 发送失败直接丢弃。
      }
    });
  }

  function capture(method, args) {
    if (busy || inFlight >= MAX_IN_FLIGHT_REQUESTS || delivering.getStore()) {
      return;
    }
    busy = true;
    try {
      const ctx = requests.getStore();
      // request_id 始终非空；平台元数据由 execd 补充。
      deliver({
        request_id: pcgTraceId() || (ctx ? ctx.requestId : startupId),
        host: ctx ? ctx.host : '',
        path: ctx ? ctx.path : '',
        level: LEVELS[method],
        log: method === 'dir' ? inspect(args[0]) : formatArgs(args)
      });
    } catch {
      // 采集失败不影响用户代码。
    } finally {
      busy = false;
    }
  }

  // req/res 的 data、end、close 等事件不在 request 分发的同步栈内，需要单独绑定上下文。
  function bindEmitter(emitter, ctx) {
    const previous = emitter.emit;
    emitter.emit = function (...emitArgs) {
      return requests.run(ctx, () => Reflect.apply(previous, this, emitArgs));
    };
  }

  const undo = [];
  try {
    for (const method of Object.keys(LEVELS)) {
      const original = console[method];
      if (typeof original !== 'function') {
        continue;
      }
      console[method] = function (...args) {
        try {
          return Reflect.apply(original, this, args);
        } finally {
          capture(method, args);
        }
      };
      undo.push(() => {
        console[method] = original;
      });
    }

    const originalEmit = http.Server.prototype.emit;
    http.Server.prototype.emit = function (event, ...args) {
      if (event !== 'request') {
        return Reflect.apply(originalEmit, this, [event, ...args]);
      }
      let ctx;
      try {
        const req = args[0];
        const trace = req.headers['eagleeye-traceid'];
        ctx = {
          requestId: validTraceId(trace) ? trace : newId(),
          host: readHost(req.headers.host),
          path: readPath(req.url)
        };
        bindEmitter(req, ctx);
        bindEmitter(args[1], ctx);
      } catch {
        ctx = undefined;
      }
      if (!ctx) {
        return Reflect.apply(originalEmit, this, [event, ...args]);
      }
      return requests.run(ctx, () => Reflect.apply(originalEmit, this, [event, ...args]));
    };
    undo.push(() => {
      http.Server.prototype.emit = originalEmit;
    });

    // 让 spawn/fork 出的 Node 子进程同样加载钩子。
    const flag = '--require ' + JSON.stringify(__filename);
    const current = process.env.NODE_OPTIONS || '';
    if (!current.includes(flag)) {
      process.env.NODE_OPTIONS = current ? current + ' ' + flag : flag;
    }
    state.installed = true;
  } catch {
    for (const restore of undo.reverse()) {
      try {
        restore();
      } catch {
        // 回滚尽力而为。
      }
    }
  }
}

try {
  install();
} catch {
  // 安装失败时保持应用原样运行。
}
`;

export const RUNTIME_BOOTSTRAP_SOURCE = String.raw`import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
try {
  require('./__efc_runtime-hooks.cjs');
} catch {
  // 采集不可用时照常启动应用。
}
await import('./start.mjs');
`;

/**
 * 把钩子和启动入口写入 code.zip 的源目录。
 * 同名文件已存在时直接失败，不覆盖用户或上游工具的文件。
 */
export async function writeRuntimeHooks(dir: string): Promise<void> {
  const files: [string, string][] = [
    [RUNTIME_HOOKS_FILE, RUNTIME_HOOKS_SOURCE],
    [RUNTIME_BOOTSTRAP_FILE, RUNTIME_BOOTSTRAP_SOURCE]
  ];
  for (const [name] of files) {
    if (fs.existsSync(path.join(dir, name))) {
      throw new Error(
        `"${name}" is a reserved file name and cannot be used in your project. ESA writes a file with this name into the function code during build. Rename "${name}" and redeploy.`
      );
    }
  }
  for (const [name, source] of files) {
    await fs.promises.writeFile(path.join(dir, name), source, { flag: 'wx' });
  }
}
