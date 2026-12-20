# 贡献指南

欢迎为 ESA CLI 提交缺陷修复、功能改进、测试和文档。本文说明从 fork 仓库到提交 Pull Request（PR）的完整流程。项目代码采用 [MIT 许可证](./LICENSE)。

拥有上游仓库写入权限的开发者可直接在上游仓库创建开发分支，向 `master` 提交 PR。团队采用 PR 审查和 CI 验证。GitHub 对合并或发布强制执行哪些审批，取决于仓库已配置的分支和环境保护规则。

## 开始之前

先查看已有的 [Issues](https://github.com/aliyun/alibabacloud-esa-cli/issues) 和 [Pull requests](https://github.com/aliyun/alibabacloud-esa-cli/pulls)，确认是否已经有人处理同一问题。小范围修复可以直接提交 PR；涉及新命令、接口兼容性或较大重构时，建议先开 Issue 讨论用途和方案。

报告缺陷时，请提供：

- ESA CLI、Node.js、操作系统及包管理器版本。
- 可复现问题的命令、配置片段或最小示例。
- 预期行为和实际结果。
- 必要的错误输出，并删除 AccessKey、SecurityToken 等凭据及私人信息。

提交 Issue 或 PR 不需要提供云账号凭据。普通 PR 的自动测试使用本地 API。维护者需要核验真实云端行为时，可以在专用账号中单独运行 6 项 ESA 集成测试。

## 1. Fork 并获取代码

在 [GitHub 仓库](https://github.com/aliyun/alibabacloud-esa-cli) 页面点击 **Fork**，创建自己的副本。将以下地址中的 `YOUR_GITHUB_USERNAME` 替换为自己的 GitHub 用户名：

```bash
git clone https://github.com/YOUR_GITHUB_USERNAME/alibabacloud-esa-cli.git
cd alibabacloud-esa-cli
git remote add upstream https://github.com/aliyun/alibabacloud-esa-cli.git
git fetch upstream
git switch -c fix/login-validation upstream/master
```

这里 `origin` 指向你的 fork，`upstream` 指向项目仓库。后续将代码推送到 `origin`，普通 PR 的目标选择 `upstream` 仓库的 `master` 分支。

项目保持单一版本线。master 进入 beta 后只合入本轮问题修复，下一版本的新功能继续留在 feature 分支；维护者可能等当前正式版完成后再合并功能 PR。紧急热修由维护者从正式 tag 创建 release 分支，第三方贡献者无需自行创建发布分支。

## 2. 安装依赖并运行 CLI

建议使用 Node.js 24 和 npm 开发。当前包声明支持 Node.js 18 及以上，CI 检查 Node.js 18、20、22、24；修改代码时需要保持这些版本上的兼容性。

在仓库根目录运行：

```bash
npm ci
npm run build
node bin/enter.cjs --version
node bin/enter.cjs --help --skip-update-check
```

本地验证修改时使用 `node bin/enter.cjs`，它运行当前仓库的构建产物。安装到系统中的 `esa` 或通过 `npx esa-cli` 获取的版本，可能不是正在修改的代码。

`npm run dev` 可监听 TypeScript 编译。修改词条、模板或运行时资源后，重新执行 `npm run build`，以更新完整产物。

## 3. 修改代码

| 位置                            | 内容                           |
| ------------------------------- | ------------------------------ |
| `src/index.ts`、`src/commands/` | CLI 入口和命令实现             |
| `src/libs/`、`src/utils/`       | API 调用、配置、构建及共享工具 |
| `src/i18n/`                     | 中英文文案                     |
| `tests/`                        | 单元、契约、端到端及集成测试   |
| `docs/`                         | 用户命令和配置文档             |
| `docs/releases/`                | 各版本的发布说明               |

沿用附近代码的组织方式和命名。修复缺陷时，维护现有测试并说明验证方式；修改命令选项、默认值、输出或退出码时，同时检查对应测试和用户文档。临时验证脚本及辅助代码验证后删除，未经明确允许不要作为项目文件保留。新增文案应使用现有国际化方式，并补齐中英文词条。

一个 PR 尽量只处理一个问题。依赖变更需要同时更新 `package.json` 和 `package-lock.json`，不要提交私有 registry 地址、凭据、构建产物或测试报告。普通贡献无需修改包版本或创建发布标签，版本发布由维护者统一处理。

### 更新构建工具

`src/build/tools.json` 固定 PCG 和 Builder 的默认版本。更新其中一项时，同时提交该包的精确版本号和对应 npm 包的 `dist.integrity`（SHA-512），保留另一项的配置。构建时该文件会原样复制到 `dist/build/tools.json`，随 CLI 一起打包。

本地和云端的常规构建都从安装的 CLI 读取这份清单，项目目录中的同名文件不会覆盖它。用 `esa build --plan` 检查当前项目会用到的工具，这条命令不会安装工具。执行构建时才会按需获取并校验工具包。

### 仿真集成分支

维护者从最新的 `sp` 分支创建开发分支，向 `sp` 提交 PR。仿真 PR 会校验工具包、运行工具清单测试、构建和试装 CLI。常规贡献和正式发布仍按原流程操作。推送前请检查公开仓库和 npm 包里不包含内部信息。

只更新工具版本时，可以在 `sp` 分支调度 `sp-tools.yml`。输入 `base` 为选择版本时看到的完整 sp 提交号，`pcg` 和 `builder` 至少填写一个精确版本。机器人保留未指定的工具，核对公网包和摘要，在 `sp-tools-<run_id>` 短分支提交清单，通过检查后合入 `sp`。同一工具已被并发改动时，先复核新版本再提交。重复选择已存在的版本会跳过建 PR。

`release-sp.yml` 单独管理仿真发布。首次创建 `sp` 时只预演打包。完成 npm 授权后，维护者可在 `sp` 上用当前完整提交号作为 `commit` 调度首次发布。此后手动 PR 合并触发发布，自动更新由机器人显式调度。工具更新工作流成功只表示合并和调度完成，需检查对应发布运行及 npm 回读结果。

- 维护者为 `esa-cli` 添加独立的 npm Trusted Publisher，绑定 `aliyun/alibabacloud-esa-cli`、`release-sp.yml` 和环境 `npm-release`，允许直接发布。保留已有的 `release.yml` 配置。
- 版本使用 `0.0.0-sp.<run_id>`，仅更新 npm 的 `sp` 标签。不创建 Git 标签或 GitHub Release，不将此版本写回仓库。生产工作流继续使用原有开关和版本规则。
- 发布成功后使用该次运行归档中的 `esa-cli.lock.json` 核对精确版本、SHA-512 和来源提交。仅打包成功的归档不得作为已发布版本使用。
- 调度失败时核对当前提交再手动调度。发布或回读失败时优先重跑同一次运行的失败任务，复用同一份包。若已被更新提交取代，检查较新的运行，避免回退标签。

## 4. 运行检查

提交代码前，在仓库根目录依次运行：

```bash
npm run lint
npm run test:ci
npm run test:release-tools
npm run build
npm run test:compat:v1
npm run test:e2e
```

单元测试检查实现逻辑和覆盖率，发布工具测试检查发布脚本，契约测试检查 CLI 对外行为，离线 E2E 检查真实进程中的交互流程。后两项需要先构建 CLI。以上检查均不要求 ESA 凭据。

开发过程中，可以先运行相关用例，例如：

```bash
npx vitest run tests/commands/login.test.ts
```

`npm test` 用于交互式运行单元测试，不能代替完整检查。只修改 Markdown 文档时，本地检查格式、链接和示例即可；PR 上的完整 CI 仍需通过。

本地无法验证某项行为时，在 PR 中说明已验证的范围和未验证的原因，便于维护者补充检查。不要将跳过的测试写成已通过。

### 在 macOS 上回归

GitHub Actions 不再申请 macOS 运行器。涉及 CLI 安装、命令入口、构建、文件路径、进程管理或本地运行时的 PR，由开发者在 Mac 上用 Node.js 24 验证待合并的提交。没有 Mac 的贡献者可请维护者代跑。

```bash
git rev-parse --short HEAD
node -p 'process.platform + " " + process.arch + " " + process.version'
npm ci && npm run test:macos
```

`test:macos` 依次执行构建、带覆盖率的单元测试和离线 E2E，已完成的同一项检查无需重复执行。命令会校验 `reports/macos-unit.json` 和 `reports/macos-e2e.json`，分别要求至少 353 和 16 项测试全部通过，不能跳过。请在 PR 中记录提交号、系统架构、Node.js 版本和结果。GitHub 不会读取本地报告，也不会等待本地回归完成。

## 5. 提交 Pull Request

检查 `git diff`，只提交本次修改。提交标题保持简短，说明具体改动；可以沿用仓库现有格式，例如 `fix: validate empty login credentials`。

推送当前分支：

```bash
git push -u origin fix/login-validation
```

在 GitHub 创建 PR，确认：

- 目标仓库：`aliyun/alibabacloud-esa-cli`。
- 目标分支：`master`。
- 来源：你的 fork 和本次开发分支。

PR 说明应写清解决的问题、修改后的行为和验证结果。有相关 Issue 时附上链接；涉及兼容性变化时说明受影响的用法。终端交互或输出发生变化时，可附上修改前后的输出。

尚未准备好合并的工作可以先提交为 Draft PR，说明还未完成的部分。

## 6. 自动检查与审查

创建或更新 PR 后，Ubuntu 上的 `CI Gate` 会依次执行 Node.js 18、20、22、24 的构建与单元测试，以及安装验证、契约测试和离线 E2E。涉及共享构建逻辑、安装、路径、进程或 Windows 运行时的改动会按需加测 Windows。`CI Gate` 只在命中这些路径时核对同一提交的 Windows 结果。只改 macOS 专用文件时，GitHub 只跑 Ubuntu，macOS 按第 4 节在本地验证。

首次贡献或其他符合仓库审批策略的 fork PR，可能需要维护者先批准工作流运行。页面显示等待批准时，不需要提供凭据或反复提交代码。

项目以 **`CI Gate`** 汇总必需检查，覆盖系统与 Node.js 矩阵、安装验证、契约测试和离线 E2E。团队约定在 CI 成功并由作者之外的维护者审查后合并，审查讨论须处理完成。已配置的分支保护可强制执行检查或在新提交后要求重新审批。若检查失败，打开失败 job 的日志，修复后推送到同一个分支，PR 会自动更新。

如果审查期间 `master` 更新，在当前贡献分支中同步上游：

```bash
git fetch upstream
git switch fix/login-validation
git merge upstream/master
```

解决冲突，重新运行受影响的检查，再执行 `git push`。新提交可能需要再次审查。讨论中说明修复方式或保留原实现的理由，方便审查人继续确认。

## 7. 合并后的版本建议和发布

PR 合并到 `master` 后，GitHub 会对合并提交再跑一次 CI。通过后，[Prepare beta](https://github.com/aliyun/alibabacloud-esa-cli/actions/workflows/prepare-beta.yml) 核对合并记录，在 **Summary** 中显示建议版本和计算依据。也可以在 **Prepare beta → Run workflow** 选择 `master`，用 `continue` 延续当前 beta，或用 `patch`、`minor`、`major` 从 npm `latest` 选择目标。这个工作流只计算建议，不占用版本号。

自动计算优先延续比 `latest` 新的 npm `beta` 系列。没有可延续的系列时，选择下一个补丁版本。序号取该系列已占用的最大数字加一，首个序号为 1。计算时检查 npm、`master`、准备和发布分支、同仓库中面向 `master` 的开放 PR 及 Git 标签。例如 `latest` 为 `1.0.14`、`beta` 为 `1.0.15-beta.9` 且没有更高占号时，下一版是 `1.0.15-beta.10`。目标正式版已被占用或版本无法递增时，维护者需要先处理冲突。

### 发布前的 macOS 回归

手动发布时，维护者在 Mac 上检出待发布的提交后执行以下检查。启用自动 beta 时，维护者在合并前对 PR 的最新提交执行检查，并在 PR 中记录提交号和结果。合并后的工作流不会等候本地确认。

以下命令使用已安装 Node.js 18、20、22、24 的 nvm。在仓库根目录执行，每个版本重新安装依赖并验证打包，最后用 Node.js 24 执行离线 E2E。

```bash
(
  set -e
  git rev-parse HEAD
  for version in 18 20 22 24; do
    nvm use "$version"
    mkdir -p "reports/node-$version"
    npm ci
    npm run lint
    npm run test:macos:unit
    cp reports/macos-unit.json "reports/node-$version/unit.json"
    npm run test:release-tools
    npm run build
    npm pack --ignore-scripts --pack-destination "reports/node-$version"
  done
  npm run test:macos:e2e
)
```

这些命令只在本地打包，不发布到 npm。正式发布仍使用 GitHub Actions 构建和校验的安装包。

### 自动发布 beta

[Release](https://github.com/aliyun/alibabacloud-esa-cli/actions/workflows/release.yml) 只处理本仓库 `master` 上由已合并 PR 产生、且 CI 成功的提交。直接推送、失败或取消的 CI、已发布的提交，以及单纯的文档或手动版本准备 PR 均不会触发新包。连续合并时仅处理最新提交。若文档 PR 取代了尚未发布的代码 PR，会在文档合入后的提交上一起验证该改动。

维护者在 **Settings → Secrets and variables → Actions → Variables** 设置仓库变量。贡献者无须提供 ESA 凭据或 npm 令牌。

| `AUTO_BETA_MODE` | 合并后执行的操作                                                                                                                                                                             |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 未设置           | 仅由 Prepare beta 生成建议。                                                                                                                                                                 |
| `verify`         | Release 在队列中重新计算候选版本，运行完整验证，保存候选包和清单。跳过发布作业，不写入 npm、Git 标签或 GitHub Release。                                                                      |
| `publish`        | 须同时设置 `RELEASE_ENABLED=true` 和 `AUTO_BETA_FIRST_VERSION`。首次发布前由 Kinice 确认完整版本号并填入后一个变量。计算结果与确认值不一致时停止。首版发布成功后保留该值，后续版本自动递增。 |

建议先用 `verify` 演练。核对 **Release → Summary** 和 `release-package` 中的 `manifest.json`、安装包及发布说明。真实发布前，确认 npm 上 `esa-cli` 的 [Trusted Publisher](https://docs.npmjs.com/trusted-publishers/) 授权本仓库的 `release.yml` 和 `npm-release` 环境，允许直接发布。该环境的分支规则需覆盖 `master` 和手动发布分支，已有审批规则仍生效。仅修改变量不会启动发布。下一次符合条件的 CI 完成后才会触发。

自动流程仅在各作业的临时目录中写入候选版本和发布说明，`master` 不会收到版本提交。自动和手动发布均在 Ubuntu、Windows 上验证 Node.js 18、20、22、24 共 8 种组合，并在两个系统上用 Node.js 24 跑离线 E2E。安装测试和契约测试在 Ubuntu 上运行。最终安装包还需通过校验和与实际安装检查。上传前再检查 `master` 是否已更新。通过后只发布到 npm `beta` 通道，并为测试过的提交创建版本标签和 [GitHub 预发布记录](https://github.com/aliyun/alibabacloud-esa-cli/releases)。

如果 npm 已有该版本，GitHub 记录却不完整，请检查原任务的版本号、摘要和草稿，保留原始构件。在原任务中选择 **Re-run failed jobs**，使用同一个包补齐发布记录。发现摘要不符、标签指向其他提交或残留草稿时先人工处理。暂停后续自动发布可将 `AUTO_BETA_MODE` 改回 `verify`。不要取消正在上传的任务。

### 手动发布

手动 beta、常规正式版和紧急热修仍从 `release/<version>` 分支启动 **Release → Run workflow**。填入不带 `v` 的版本号、审核过的完整提交 SHA 和发布类型。正式版填入当前同系列的 beta 版本作为来源，热修填入当前正式版和修复原因。两者发布到 npm `latest` 通道。自动发布开关不允许把 beta 自动晋级为正式版。

正式版只允许在已验证的 beta 上更新版本号、变更日志与本次发布说明。如果后续 `master` 已有其他文件变化，从 beta 对应的标签创建版本准备分支，保留已审查的候选提交并确保它进入 `master` 历史，或先验证并发布新的 beta。不要通过移动标签或覆盖已有 npm 版本来处理冲突。
