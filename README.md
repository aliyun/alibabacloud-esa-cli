# Alibaba Cloud ESA CLI

**English** • [简体中文](https://github.com/aliyun/alibabacloud-esa-cli/blob/master/zh_CN.md)

[![npm version](https://img.shields.io/npm/v/esa-cli?style=flat-square)](https://www.npmjs.com/package/esa-cli)
[![CI](https://img.shields.io/github/actions/workflow/status/aliyun/alibabacloud-esa-cli/main.yml?branch=master&style=flat-square&label=CI)](https://github.com/aliyun/alibabacloud-esa-cli/actions/workflows/main.yml)
![Node.js](https://img.shields.io/badge/Node.js-18%20%7C%2020%20%7C%2022%20%7C%2024-3c873a?style=flat-square)
[![TypeScript](https://img.shields.io/badge/TypeScript-blue?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org)

ESA CLI is a command-line tool for developing and deploying edge functions and static sites on [Alibaba Cloud ESA Functions and Pages](https://www.alibabacloud.com/help/en/edge-security-acceleration/esa/user-guide/what-is-functions-and-pages/).

<p>
  <a href="https://discord.gg/BxcRVEeh">
    <img alt="Discord CN" src="https://img.shields.io/badge/Discord-中文-5865F2?logo=discord&logoColor=white" />
  </a>
  <a href="https://discord.gg/SHYe5926" style="margin-left:8px;">
    <img alt="Discord EN" src="https://img.shields.io/badge/Discord-English-5865F2?logo=discord&logoColor=white" />
  </a>
</p>

[Get started](#getting-started) • [Templates](#templates) • [Configuration](#configuration) • [Commands](#commands) • [Development](#development) • [Resources](#resources)

## Features

- **Project scaffolding** with edge function templates and frontend framework starters.
- **Local development** with automatic rebuilds, upstream proxying, and local KV and cache support.
- **Versioned deployments** for functions, static assets, or both. Deploy to staging or production and split traffic between versions.
- **Project management** for environment variables, encrypted secrets, domains, and routes.

## Prerequisites

- Node.js 18 or later and npm. Node.js 24 is recommended. Some framework starters require a newer Node.js version than the CLI.
- An Alibaba Cloud account with ESA Functions and Pages access for cloud operations.

## Installation

Install ESA CLI as a development dependency in an existing project.

```bash
npm i -D esa-cli@latest
npx esa-cli --version
```

Alternatively, install globally with `npm i -g esa-cli@latest`. Both `esa-cli` and `esa` are available after global installation.

## Getting Started

### 1. Create a Project

Create a local edge function from the `Hello World` template. No account is required.

```bash
npx esa-cli@latest init hello-esa --template "Hello World" --install-esa-cli --no-deploy --no-git
cd hello-esa
```

### 2. Develop Locally

```bash
npx esa-cli dev
```

Open [http://localhost:18080](http://localhost:18080). The CLI rebuilds the function when you save `src/index.js`. Press `Ctrl+C` to stop the server.

For static sites, use the framework’s development server. Run the project’s build command (typically `npm run build`) before deployment. ESA CLI uploads the files in `assets.directory`.

### 3. Authenticate

Sign in with an AccessKey pair or temporary STS credentials.

```bash
npx esa-cli login
```

In CI, inject `ESA_ACCESS_KEY_ID` and `ESA_ACCESS_KEY_SECRET` through the CI secret manager. For STS credentials, also set `ESA_SECURITY_TOKEN`. See [credential sources and precedence](https://github.com/aliyun/alibabacloud-esa-cli/blob/master/docs/Commands_en.md#login).

> [!WARNING]
> Credentials passed as command arguments can appear in shell history and process listings. Use interactive login or environment variables.

### 4. Commit and Deploy

Run these commands from the project root to deploy to staging and check the active version.

```bash
npx esa-cli deploy --environment staging
npx esa-cli deployments list
```

> [!IMPORTANT]
> Both `commit` and `deploy` default to **production**. Check the account and project name before deploying.

`commit` creates a version without deploying it. `deploy` can create and deploy a version in one step or select an existing version with `--version`. Each new version captures the target environment’s variables and secrets. A staging-bound version cannot be deployed to production.

Use `--no-preview` to keep the preview URL and access token out of CI logs. To split traffic, pass `--versions v1:80,v2:20` with two actual version IDs. See [deployment options](https://github.com/aliyun/alibabacloud-esa-cli/blob/master/docs/Commands_en.md#deploy).

## Templates

Run `npx esa-cli@latest init --no-deploy` to select a template interactively without deploying.

### Edge Functions

Pass the exact template name to `--template`, for example `--template "KV Storage"`. Available templates depend on the installed [esa-template](https://www.npmjs.com/package/esa-template) version.

| Use case             | Template names                                                                       |
| -------------------- | ------------------------------------------------------------------------------------ |
| Basics and rendering | `Hello World`, `React SSR Demo`                                                      |
| Traffic and HTTP     | `A/B Test`, `Follow origin 302`, `302 Redirect`, `Modify headers`                    |
| URL signing          | `Type A signing`, `Type B signing`, `Type C signing`                                 |
| Storage and caching  | `KV Storage`, `Cache API`                                                            |
| AI and MCP           | `DeepSeek model invocation`, `Stateless MCP Template`, `Stateless AMap MCP Template` |

### Frontend Frameworks

| Framework    | `--framework`  | Mode                    | Output directory |
| ------------ | -------------- | ----------------------- | ---------------- |
| React        | `react`        | Vite                    | `./dist`         |
| Vue          | `vue`          | Vite                    | `./dist`         |
| Next.js      | `nextjs`       | Static export only      | `./out`          |
| Astro        | `astro`        | Static site             | `./dist`         |
| React Router | `react-router` | Single-page application | `./build/client` |

React and Vue also accept `--language typescript` or `--language javascript`.

## Configuration

ESA CLI searches the current directory and its parents for `esa.jsonc` or `esa.toml`. Use `entry` for an edge function, `assets.directory` for a static site, or both for a hybrid project.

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
> When `assets.notFoundStrategy` is set, the static fallback takes precedence over the function for navigation requests.

See the [configuration guide](https://github.com/aliyun/alibabacloud-esa-cli/blob/master/docs/Config_en.md) for all fields and examples.

### Corporate HTTP/HTTPS Proxies

API requests, uploads, and CLI update checks support proxy environment variables.

```bash
export HTTPS_PROXY=http://proxy.example.com:9400
export HTTP_PROXY=http://proxy.example.com:9400
export NO_PROXY="localhost,127.0.0.1,[::1],.example.internal"
```

Lowercase variables take precedence. `ALL_PROXY` provides a fallback. `NO_PROXY` accepts hosts, hosts with ports, and domain suffixes. Use `*` to bypass all proxies.

## Commands

| Command                           | Description                                                              |
| --------------------------------- | ------------------------------------------------------------------------ |
| `esa-cli init [name]`             | Create a project from a function template or framework starter.          |
| `esa-cli login`                   | Sign in with an AccessKey pair or STS credentials.                       |
| `esa-cli logout`                  | Clear locally saved credentials.                                         |
| `esa-cli dev [entry]`             | Run an edge function locally.                                            |
| `esa-cli commit [entry]`          | Create a version without deploying it.                                   |
| `esa-cli deploy [entry]`          | Deploy a new or existing version, or split traffic between two versions. |
| `esa-cli env list/set/delete`     | Manage runtime environment variables.                                    |
| `esa-cli secret put/bulk`         | Store an encrypted secret or import secrets from a file.                 |
| `esa-cli deployments list`        | List versions and active deployments.                                    |
| `esa-cli deployments delete`      | Delete one or more versions.                                             |
| `esa-cli project list`            | List projects in the current account.                                    |
| `esa-cli project delete`          | Delete a project.                                                        |
| `esa-cli site list`               | List active ESA sites.                                                   |
| `esa-cli domain add/list/delete`  | Manage domain bindings.                                                  |
| `esa-cli route add/list/delete`   | Manage route bindings.                                                   |
| `esa-cli config --local/--global` | Edit project or global CLI settings.                                     |
| `esa-cli lang`                    | Switch between English and Simplified Chinese.                           |

Run `npx esa-cli <command> --help` or see the [command reference](https://github.com/aliyun/alibabacloud-esa-cli/blob/master/docs/Commands_en.md).

## Development

Clone the repository and build the CLI locally. If you use a fork, substitute its URL below.

```bash
git clone https://github.com/aliyun/alibabacloud-esa-cli.git
cd alibabacloud-esa-cli
npm ci
npm run build
node bin/enter.cjs --help
```

### Contributing and Using the Development Skill

Create a branch in the upstream repository if you have write access, or use a personal fork. Run the [contribution checks](https://github.com/aliyun/alibabacloud-esa-cli/blob/master/CONTRIBUTING.md#4-运行检查) and open a pull request against `master`.

The optional `esa-cli-dev` skill uses Git and GitHub CLI (`gh`) to create branches, run checks, open pull requests, and track CI. It does not merge or publish releases.

Open a checkout containing `.agents/skills/esa-cli-dev/SKILL.md` in your coding assistant. For GitHub operations, check `gh auth status` and sign in with `gh auth login` if needed.

| Client                     | Invocation     |
| -------------------------- | -------------- |
| Codex                      | `$esa-cli-dev` |
| Claude Code, Cursor, Qoder | `/esa-cli-dev` |

For example, enter the following request in Codex.

```text
$esa-cli-dev Run the checks for my changes and draft a PR description. Do not push or open a PR.
```

## Troubleshooting

- Use `--debug` for detailed logs. Redact credentials before sharing output.
- Check `entry` and `assets.directory` if packaging fails. Run commands from the project root.
- If the CLI uses an unexpected account, check `ESA_*` and `ALIBABA_CLOUD_*`. Environment variables override saved credentials.
- Use `--skip-update-check` or `ESA_NO_UPDATE_CHECK=1` to skip the CLI update check.
- For compatibility wrappers, set `ALIBABA_CLOUD_ESA_CLI_COMPAT_MODE` to the command name to display in help and errors.
- If a domain or route binding fails, verify that the site is active in the current account.

## Resources

- [Command reference](https://github.com/aliyun/alibabacloud-esa-cli/blob/master/docs/Commands_en.md) • [Configuration guide](https://github.com/aliyun/alibabacloud-esa-cli/blob/master/docs/Config_en.md)
- [Deployment guide](https://www.alibabacloud.com/help/en/edge-security-acceleration/esa/user-guide/create-pages-by-cli) • [Functions and Pages API](https://www.alibabacloud.com/help/en/edge-security-acceleration/esa/user-guide/api-documentation/)
- [Contributing (Chinese)](https://github.com/aliyun/alibabacloud-esa-cli/blob/master/CONTRIBUTING.md) • [Report an issue](https://github.com/aliyun/alibabacloud-esa-cli/issues) • [Releases](https://github.com/aliyun/alibabacloud-esa-cli/releases) • [MIT license](https://github.com/aliyun/alibabacloud-esa-cli/blob/master/LICENSE)
