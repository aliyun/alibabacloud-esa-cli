# 阿里云 ESA CLI

[English](https://github.com/aliyun/alibabacloud-esa-cli/blob/master/README.md) • **简体中文**

[![npm version](https://img.shields.io/npm/v/esa-cli?style=flat-square)](https://www.npmjs.com/package/esa-cli)
[![CI](https://img.shields.io/github/actions/workflow/status/aliyun/alibabacloud-esa-cli/main.yml?branch=master&style=flat-square&label=CI)](https://github.com/aliyun/alibabacloud-esa-cli/actions/workflows/main.yml)
![Node.js](https://img.shields.io/badge/Node.js-18%20%7C%2020%20%7C%2022%20%7C%2024-3c873a?style=flat-square)
[![TypeScript](https://img.shields.io/badge/TypeScript-blue?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org)

ESA CLI 是[阿里云 ESA 函数和 Pages](https://help.aliyun.com/zh/edge-security-acceleration/esa/user-guide/what-is-functions-and-pages/)的命令行工具，可用于开发、调试和部署边缘函数与静态站点。

<p>
  <a href="https://discord.gg/BxcRVEeh">
    <img alt="Discord CN" src="https://img.shields.io/badge/Discord-中文-5865F2?logo=discord&logoColor=white" />
  </a>
  <a href="https://discord.gg/SHYe5926" style="margin-left:8px;">
    <img alt="Discord EN" src="https://img.shields.io/badge/Discord-English-5865F2?logo=discord&logoColor=white" />
  </a>
</p>

[快速开始](#快速开始) • [项目模板](#项目模板) • [配置](#配置) • [命令](#命令) • [参与开发](#参与开发) • [相关资源](#相关资源)

## 功能特性

- 使用边缘函数模板或前端框架脚手架**初始化项目**。
- **本地开发**支持自动重新打包、回源代理、KV 和缓存调试。
- 将边缘函数和静态资源独立或组合**部署到预发或生产环境**，并按版本分配流量。
- 在命令行中**管理项目**的环境变量、加密密钥、域名和路由。

## 环境要求

- Node.js 18 或更高版本及 npm，推荐使用 Node.js 24。部分框架脚手架对 Node.js 版本有更高要求。
- 执行云端操作时，需要具备 ESA 函数和 Pages 访问权限的阿里云账号。

## 安装

在已有项目中将 ESA CLI 安装为开发依赖。

```bash
npm i -D esa-cli@latest
npx esa-cli --version
```

也可执行 `npm i -g esa-cli@latest` 全局安装。安装后可使用 `esa-cli` 或 `esa` 命令。

## 快速开始

### 1. 创建项目

使用 `Hello World` 模板在本地创建边缘函数项目，无需登录。

```bash
npx esa-cli@latest init hello-esa --template "Hello World" --install-esa-cli --no-deploy --no-git
cd hello-esa
```

### 2. 本地开发

```bash
npx esa-cli dev
```

访问 [http://localhost:18080](http://localhost:18080) 查看响应。修改并保存 `src/index.js` 后，CLI 会自动重新打包函数。按 `Ctrl+C` 停止服务。

静态站点使用框架提供的开发服务器预览。部署前需执行项目的构建命令（通常为 `npm run build`），CLI 会上传 `assets.directory` 指定目录中的文件。

### 3. 身份认证

使用 AccessKey ID 和 AccessKey Secret，或 STS 临时凭据登录。

```bash
npx esa-cli login
```

在 CI 中，通过密钥管理功能注入 `ESA_ACCESS_KEY_ID` 和 `ESA_ACCESS_KEY_SECRET`。使用 STS 临时凭据时，还需设置 `ESA_SECURITY_TOKEN`。详见[凭据来源与优先级](https://github.com/aliyun/alibabacloud-esa-cli/blob/master/docs/Commands_zh_CN.md#login)。

> [!WARNING]
> 命令行参数中的凭据可能出现在 Shell 历史记录和进程列表中。建议使用交互式登录或环境变量。

### 4. 创建版本与部署

在项目根目录执行以下命令，将项目部署到预发环境并查看当前生效的版本。

```bash
npx esa-cli deploy --environment staging
npx esa-cli deployments list
```

> [!IMPORTANT]
> `commit` 和 `deploy` 默认使用**生产环境**。部署前请核对账号和项目名。

`commit` 只创建版本，保留当前部署。`deploy` 可直接创建并部署新版本，也可通过 `--version` 指定已有版本。新版本会保存目标环境的变量和密钥快照。绑定预发环境的版本不能直接部署到生产环境。

在 CI 中使用 `--no-preview` 可避免将预览链接和访问令牌写入日志。如需分配流量，可使用 `--versions v1:80,v2:20`，将其中的两个版本号替换为实际值。详见[部署参数](https://github.com/aliyun/alibabacloud-esa-cli/blob/master/docs/Commands_zh_CN.md#deploy)。

## 项目模板

运行 `npx esa-cli@latest init --no-deploy` 可交互选择模板，并跳过部署。

### 边缘函数

通过 `--template` 指定完整的英文模板名，例如 `--template "KV Storage"`。可用模板取决于已安装的 [esa-template](https://www.npmjs.com/package/esa-template) 版本。

| 应用场景             | 模板名称                                                                             |
| -------------------- | ------------------------------------------------------------------------------------ |
| 基础示例与渲染       | `Hello World`、`React SSR Demo`                                                      |
| 流量与 HTTP 请求处理 | `A/B Test`、`Follow origin 302`、`302 Redirect`、`Modify headers`                    |
| URL 鉴权             | `Type A signing`、`Type B signing`、`Type C signing`                                 |
| 存储与缓存           | `KV Storage`、`Cache API`                                                            |
| AI 与 MCP            | `DeepSeek model invocation`、`Stateless MCP Template`、`Stateless AMap MCP Template` |

### 前端框架

| 框架         | `--framework`  | 模式       | 输出目录         |
| ------------ | -------------- | ---------- | ---------------- |
| React        | `react`        | Vite       | `./dist`         |
| Vue          | `vue`          | Vite       | `./dist`         |
| Next.js      | `nextjs`       | 仅静态导出 | `./out`          |
| Astro        | `astro`        | 静态站点   | `./dist`         |
| React Router | `react-router` | 单页应用   | `./build/client` |

React 和 Vue 项目可通过 `--language typescript` 或 `--language javascript` 指定开发语言。

## 配置

ESA CLI 从当前目录逐级向上查找 `esa.jsonc` 或 `esa.toml`。边缘函数通过 `entry` 指定入口文件，静态站点通过 `assets.directory` 指定资源目录。混合项目可同时配置两者。

```jsonc
{
  "name": "my-esa-app",
  "description": "My ESA Functions & Pages project",
  "entry": "./src/index.ts",
  "assets": {
    "directory": "./dist",
    "notFoundStrategy": "singlePageApplication"
  },
  "dev": {
    "port": 18080,
    "localUpstream": "https://example.com"
  }
}
```

> [!NOTE]
> 设置 `assets.notFoundStrategy` 后，页面导航请求优先使用静态资源回退策略，不会触发函数。

完整字段和示例见[配置指南](https://github.com/aliyun/alibabacloud-esa-cli/blob/master/docs/Config_zh_CN.md)。

### 企业 HTTP/HTTPS 代理

API 请求、上传和 CLI 版本检查支持通过环境变量配置代理。

```bash
export HTTPS_PROXY=http://proxy.example.com:9400
export HTTP_PROXY=http://proxy.example.com:9400
export NO_PROXY="localhost,127.0.0.1,[::1],.example.internal"
```

同名变量以小写优先。`ALL_PROXY` 用作后备代理。`NO_PROXY` 支持主机名、带端口的主机名和域名后缀。设为 `*` 时，所有请求均绕过代理。

## 命令

| 命令                              | 说明                                           |
| --------------------------------- | ---------------------------------------------- |
| `esa-cli init [name]`             | 通过函数模板或前端框架创建项目。               |
| `esa-cli login`                   | 使用 AccessKey 或 STS 临时凭据登录。           |
| `esa-cli logout`                  | 清除本地保存的凭据。                           |
| `esa-cli dev [entry]`             | 在本地运行边缘函数。                           |
| `esa-cli commit [entry]`          | 创建版本，保留当前部署。                       |
| `esa-cli deploy [entry]`          | 部署新版本或已有版本，或在两个版本间分配流量。 |
| `esa-cli env list/set/delete`     | 管理运行时环境变量。                           |
| `esa-cli secret put/bulk`         | 添加加密密钥或从文件批量导入。                 |
| `esa-cli deployments list`        | 查看版本列表及当前部署。                       |
| `esa-cli deployments delete`      | 删除一个或多个版本。                           |
| `esa-cli project list`            | 列出当前账号下的项目。                         |
| `esa-cli project delete`          | 删除项目。                                     |
| `esa-cli site list`               | 列出已激活的 ESA 站点。                        |
| `esa-cli domain add/list/delete`  | 管理域名绑定。                                 |
| `esa-cli route add/list/delete`   | 管理路由绑定。                                 |
| `esa-cli config --local/--global` | 编辑项目配置或全局配置。                       |
| `esa-cli lang`                    | 切换简体中文或英文。                           |

运行 `npx esa-cli <command> --help` 或查阅[命令参考](https://github.com/aliyun/alibabacloud-esa-cli/blob/master/docs/Commands_zh_CN.md)。

## 参与开发

克隆仓库并在本地构建 CLI。通过个人 fork 开发时，请将下方地址替换为 fork 的仓库地址。

```bash
git clone https://github.com/aliyun/alibabacloud-esa-cli.git
cd alibabacloud-esa-cli
npm ci
npm run build
node bin/enter.cjs --help
```

### 协作开发与 Skill 使用

拥有上游仓库写权限的开发者可直接在上游创建分支，其他贡献者通过个人 fork 开发。完成[提交前检查](https://github.com/aliyun/alibabacloud-esa-cli/blob/master/CONTRIBUTING.md#4-运行检查)后，向 `master` 提交 Pull Request。

可选的 `esa-cli-dev` Skill 通过 Git 和 GitHub CLI（`gh`）创建分支、运行检查、提交 PR 和跟踪 CI。该 Skill 不执行合并或发布。

在编程助手中打开包含 `.agents/skills/esa-cli-dev/SKILL.md` 的仓库根目录。操作 GitHub 前，使用 `gh auth status` 检查登录状态，未登录时执行 `gh auth login`。

| 客户端                     | 调用方式       |
| -------------------------- | -------------- |
| Codex                      | `$esa-cli-dev` |
| Claude Code、Cursor、Qoder | `/esa-cli-dev` |

以 Codex 为例，可在对话中输入以下指令。

```text
$esa-cli-dev 检查当前改动，运行相关测试并起草 PR 描述。不要推送或创建 PR。
```

## 常见问题

- 使用 `--debug` 查看详细日志。分享日志前请移除敏感凭据。
- 打包失败时，检查 `entry` 和 `assets.directory` 指向的文件和目录是否存在，并在项目根目录执行命令。
- 登录账号与预期不符时，检查 `ESA_*` 和 `ALIBABA_CLOUD_*` 环境变量。环境变量优先于本地保存的凭据。
- 使用 `--skip-update-check` 或 `ESA_NO_UPDATE_CHECK=1` 跳过 CLI 版本检查。
- 通过其他命令封装 CLI 时，可将 `ALIBABA_CLOUD_ESA_CLI_COMPAT_MODE` 设为帮助和报错中显示的命令名。
- 域名或路由绑定失败时，确认站点已在当前账号下激活。

## 相关资源

- [命令参考](https://github.com/aliyun/alibabacloud-esa-cli/blob/master/docs/Commands_zh_CN.md) • [配置指南](https://github.com/aliyun/alibabacloud-esa-cli/blob/master/docs/Config_zh_CN.md)
- [部署指南](https://help.aliyun.com/zh/edge-security-acceleration/esa/user-guide/create-pages-by-cli) • [函数和 Pages API](https://help.aliyun.com/zh/edge-security-acceleration/esa/user-guide/api-documentation/)
- [贡献指南](https://github.com/aliyun/alibabacloud-esa-cli/blob/master/CONTRIBUTING.md) • [反馈问题](https://github.com/aliyun/alibabacloud-esa-cli/issues) • [版本记录](https://github.com/aliyun/alibabacloud-esa-cli/releases) • [MIT 许可证](https://github.com/aliyun/alibabacloud-esa-cli/blob/master/LICENSE)
