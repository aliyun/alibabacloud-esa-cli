function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

// Preserve TestStep startup semantics, including Linux read-only mounts.
export function createStartScript(env: Record<string, string> = {}): string {
  const lines = Object.entries(env)
    .filter(([key]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
    .map(([key, value]) =>
      key === 'PORT'
        ? `export PORT=${shellQuote(String(value))}`
        : `[ -n "\${${key}+x}" ] || export ${key}=${shellQuote(String(value))}`
    );
  return `# ESA EFC 启动脚本（RWA 生成）：设置运行参数，修复执行权限后 exec，进程直接替换，不常驻。
set -e
${lines.join('\n')}
bin=$1
shift
executable() {
  case $(ls -lL "$1") in
    -??x* | -?????x* | -????????x*) return 0 ;;
  esac
  return 1
}
if executable "$bin"; then
  exec "$bin" "$@"
fi
chmod +x "$bin" 2>/dev/null || true
if executable "$bin"; then
  exec "$bin" "$@"
fi
for loader in /lib64/ld-linux-x86-64.so.2 /lib/x86_64-linux-gnu/ld-linux-x86-64.so.2; do
  if [ -f "$loader" ] && "$loader" --verify "$bin" >/dev/null 2>&1; then
    echo "[esa-start] $bin is not executable, loading via $loader" >&2
    exec "$loader" "$bin" "$@"
  fi
done
echo "[esa-start] $bin is not executable and cannot be loaded by ld.so" >&2
exit 126
`;
}
