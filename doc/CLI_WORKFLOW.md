# ESA CLI 开发、测试与发布操作手册

本文说明如何修改 ESA CLI、验证改动、提交 PR，以及发布 npm 包。它面向项目开发者、外部贡献者和发布维护者，不是使用 CLI 部署应用的教程。

日常开发和发布是两件独立的事：代码合入 `master` 且检查通过后，开发任务完成；用户要安装到新版本，还需要发布维护者手动运行 `Release`。

| 要做的事                 | 阅读章节                                        | 完成标准                             |
| ------------------------ | ----------------------------------------------- | ------------------------------------ |
| 有上游写权限，修改项目   | [内部开发者](#内部开发者)                       | PR 合入 `master`，合并后的 CI 通过   |
| 没有上游写权限，贡献代码 | [第三方贡献者](#第三方贡献者)                   | 提交 PR、完成修改，由上游维护者合并  |
| 本地运行、测试和提交     | [本地自测与提交](#本地自测与提交)               | 检查通过，推送本次改动               |
| 查看自动检查或处理失败   | [CI 测试清单](#ci-测试清单)                     | 最新提交的 `CI Gate` 成功            |
| 查询下一个 beta 版本号   | [查询建议版本](#查询建议版本)                   | 在 Summary 看到建议；不执行发布      |
| 发布 beta                | [首次配置](#首次配置) → [发布 beta](#发布-beta) | npm、GitHub 发布记录和安装结果均正确 |
| 发布正式版或紧急修复     | [正式版与紧急热修](#正式版与紧急热修)           | 完成发布验收；热修还需合回 `master`  |

### 阅读和执行约定

- 上游仓库是 [aliyun/alibabacloud-esa-cli](https://github.com/aliyun/alibabacloud-esa-cli)。下文按近期已合入上游 `master` 的流程说明。
- 命令按 Bash 或 zsh 编写，Windows 可用 Git Bash。克隆后，命令均在仓库根目录执行。
- 示例用户名、分支名、版本号和提交号必须换成实际值。连续步骤中的 `VERSION` 等变量只在当前终端有效；换终端后重新赋值。
- 切换或创建分支前执行 `git status --short`。有输出表示存在未提交或未跟踪文件，先确认并保存自己的改动，不要直接删除或覆盖。
- 普通开发、本地自动测试和默认发布检查不需要 ESA 测试账号。真实云端验证是单独操作。

| 文中名称           | 具体含义                                                             |
| ------------------ | -------------------------------------------------------------------- |
| PR（Pull Request） | 请求把一个分支的改动合入另一个分支，由维护者审查                     |
| CI                 | GitHub Actions 自动执行的安装、测试、构建等检查                      |
| `CI Gate`          | PR 上的检查名称。它执行日常检查，并确认需要的补充测试通过            |
| SHA                | Git 提交编号。发布输入要求完整的 40 位编号，不接受短编号             |
| beta               | 供验收的预发布版本，例如 `1.0.15-beta.2`                             |
| `latest` / `beta`  | npm 的安装标签，分别指向当前正式版和当前 beta；不是 Git 分支         |
| 发布候选           | 本次准备发布的确定版本和确定提交，使用 `release/完整版本号` 分支记录 |

## 开发和发布的操作顺序

### 日常开发

```mermaid
flowchart TD
    branch["从 master 建分支并自测"]
    branch -->|有上游写权限| upstream["推送到上游工作分支"]
    branch -->|通过个人仓库贡献| fork["推送到个人 fork"]
    upstream --> pr["向 master 提交或更新 PR"]
    fork --> pr
    pr --> gate["Ubuntu 运行 CI Gate"]
    pr -->|涉及平台差异| desktop["加测 macOS 或 Windows"]
    desktop -->|汇总结果| gate
    pr --> review["由作者之外的维护者审查"]
    gate --> ready{"检查和审查都通过？"}
    review --> ready
    ready -->|否| fix["修复并自测，推送原分支"]
    fix --> pr
    ready -->|是| merge["合入 master 并复查 CI"]
    merge -->|通过| done(["开发完成，尚未发布"])
```

1. 从最新 `master` 创建工作分支，修改代码和测试。
2. 在本地运行检查，提交并推送工作分支。
3. 创建目标为 `master` 的 PR。GitHub 自动执行 CI，需要时追加 macOS 或 Windows 测试。
4. 修复检查失败和审查意见，在原分支继续提交，更新同一个 PR。
5. 检查通过、维护者批准后合并，再确认合并后的 `master` CI 通过。到此完成开发，不会发布 npm 包。

### 发布新版本

```mermaid
flowchart TD
    beta["查看建议，确认 beta 版本"]
    stable["正式版选取已验收的 beta"]
    hotfix["热修从正式版标签建分支"]
    beta --> prepare["合入 master 并通过 CI"]
    stable -->|先核对允许的差异| prepare
    prepare --> pin["从该提交建 release 分支"]
    hotfix --> patch["热修 PR 合入 release 分支"]
    pin --> release["选定 SHA，手动运行 Release"]
    patch --> release
    release --> verify["验证候选，跑三平台 CI"]
    verify --> pack["校验并试装最终 npm 包"]
    pack --> approval["按环境要求完成审批"]
    approval --> publish["发布 npm 包和 GitHub Release"]
    publish --> check["核对版本、发布记录并试装"]
    check -->|仅热修| sync["提 PR 合回 master"]
```

1. 查询并确认版本号。
2. 提交版本号和发布说明的 PR，合入 `master`，等待对应 CI 通过。
3. 从通过检查的提交创建 `release/完整版本号` 分支。
4. 手动运行 `Release`。它检查版本和提交，执行完整 CI，生成安装包并试装。
5. 若 `npm-release` 设置了审批人，由审阅人批准；未设置审批人时，检查通过后会直接继续。
6. 工作流发布此前验证过的包，创建 Git 标签和 GitHub Release。维护者再检查公开结果并安装验证。

紧急修复的起点不同：从当前正式版的 Git 标签创建分支，将修复 PR 合入对应 `release/` 分支，再发布，最后合回 `master`。具体命令见[紧急修复当前正式版](#紧急修复当前正式版)。

`Prepare beta` 只查询并计算建议，不修改代码、不预留版本号，也不发布。`Release` 是实际发布操作，不能当作仅运行测试的入口。

## 内部开发者

适用于能向上游推送工作分支的人。以下用修复登录参数校验举例。

### 第 1 步：克隆上游仓库

本机已配置 GitHub SSH 密钥时执行下面的命令。使用 HTTPS 时，在仓库的 **Code → HTTPS** 复制地址替换克隆地址，通过本机 Git 凭据管理器登录。

```bash
git clone git@github.com:aliyun/alibabacloud-esa-cli.git
cd alibabacloud-esa-cli
git remote -v
```

确认 `origin` 指向 `aliyun/alibabacloud-esa-cli`。已有本地仓库时直接核对远端即可。

### 第 2 步：从最新 master 创建工作分支

确认工作区干净后执行。`fix/login-validation` 是示例名称，按本次需求替换；已有同名分支时不要重复创建。`git fetch` 更新远端分支记录，不会合并代码；下一行从 `origin/master` 创建并切换到工作分支。

```bash
git fetch origin
git switch --no-track -c fix/login-validation origin/master
```

### 第 3 步：修改、验证并推送

执行[本地自测与提交](#本地自测与提交)中的安装、修改、检查和提交步骤，直到工作分支推送成功，再继续下一步。

### 第 4 步：创建 PR

1. 打开上游仓库的 **Pull requests → New pull request**。
2. 左侧 `base` 选 `master`，表示合入哪个分支；右侧 `compare` 选 `fix/login-validation`，表示提交哪个分支的改动。
3. 点 **Create pull request**，填写解决的问题、兼容性影响和实际测试结果。
4. 在 **Reviewers** 选择一位作者之外的维护者。等待检查和审查；需要修改时继续推送原分支，不另建 PR。

### 第 5 步：合并并检查 master

按[审查与合并](#审查与合并)完成 PR。合并后打开 [Actions → CI](https://github.com/aliyun/alibabacloud-esa-cli/actions/workflows/main.yml)，找到分支为 `master`、提交号与合并记录一致的运行，确认 `CI Gate` 成功。PR 检查通过不能代替合并后的检查。

## 第三方贡献者

适用于向自己的 GitHub 副本推送、再请上游维护者合入的人。先在上游的 **Issues** 和 **Pull requests** 搜索同一问题。涉及新命令或兼容性变化时，建议先开 Issue 说明用法。

### 第 1 步：Fork 上游仓库

打开上游仓库，点 **Fork → Create a new fork**，在 **Owner** 选择自己的账号，再点 **Create fork**。这会在自己的账号下创建仓库副本，后续将工作分支推送到这个副本。

### 第 2 步：克隆自己的仓库并添加上游远端

把 `YOUR_GITHUB_USERNAME` 换成自己的 GitHub 用户名，首次克隆时执行：

```bash
git clone https://github.com/YOUR_GITHUB_USERNAME/alibabacloud-esa-cli.git
cd alibabacloud-esa-cli
git remote add upstream https://github.com/aliyun/alibabacloud-esa-cli.git
git remote -v
```

确认 `origin` 是自己的 fork，`upstream` 是 `aliyun/alibabacloud-esa-cli`。本机已经配置这两个远端时，直接进入下一步。

### 第 3 步：从上游最新 master 创建工作分支

工作区干净后执行。这里使用 `upstream/master`，不依赖自己 fork 的 `master` 是否已同步。

```bash
git fetch upstream
git switch --no-track -c fix/login-validation upstream/master
```

### 第 4 步：修改、验证并推送到自己的 fork

执行[本地自测与提交](#本地自测与提交)，直到首次推送成功。提交命令相同，但这里的 `origin` 指向自己的 fork，不是上游仓库。

### 第 5 步：创建跨仓库 PR

在上游打开 **Pull requests → New pull request → compare across forks**。按下表选择合入目标和改动来源，再点 **Create pull request**，填写问题、改动和测试结果。

| GitHub 字段               | 选择                                     |
| ------------------------- | ---------------------------------------- |
| base repository / base    | `aliyun/alibabacloud-esa-cli` / `master` |
| head repository / compare | 自己的 fork / `fix/login-validation`     |

### 第 6 步：处理审查意见

若显示 **Awaiting approval**，需要上游维护者检查本次提交及工作流改动，再点 **Approve and run** 启动测试；贡献者无需提供 ESA 或 npm 凭据。

收到修改意见后，在原工作分支修改、自测、提交并执行 `git push`。原 PR 会自动更新。由上游维护者合并和决定是否发布，贡献者无需创建 `release/` 分支。

## 本地自测与提交

### 第一次跑起来

建议使用 Node.js 24 和 npm，项目声明支持 Node.js 18 及以上。先确认版本，再按锁文件安装依赖、构建 CLI：

```bash
node --version
npm --version
npm ci
npm run build
node bin/enter.cjs --version
node bin/enter.cjs --help --skip-update-check
```

完成后，`--version` 应输出当前 `package.json` 的版本，`--help` 应显示命令帮助。

本地测试统一用 `node bin/enter.cjs`，它执行当前仓库的构建结果。直接输入 `esa` 可能执行全局安装的旧版本。`--skip-update-check` 只跳过更新查询，不会跳过命令本身的验证。

修改 TypeScript 时，可在一个终端执行 `npm run dev` 持续编译，在另一个终端运行 CLI。该命令不会启动 CLI 服务，也不会生成词条或复制模板、运行时资源。首次使用，以及修改这些资源后，都要执行 `npm run build`。

### 修改和验证

按改动类型找到对应文件：

| 要改的内容     | 位置                                           | 同时检查                                                  |
| -------------- | ---------------------------------------------- | --------------------------------------------------------- |
| 命令和参数     | `src/commands/`，命令注册入口为 `src/index.ts` | `tests/` 中的相关测试、`docs/` 中的用户说明               |
| 公共逻辑       | `src/libs/`、`src/utils/`                      | 调用该逻辑的命令和对应测试                                |
| 依赖           | `package.json`                                 | 同步更新并提交 `package-lock.json`，使用公网 npm registry |
| 开发和发布说明 | `doc/`                                         | 命令、文件路径和步骤与实现一致                            |

例如，修改登录校验后，先执行 `npx vitest run tests/commands/login.test.ts`，确认相关用例通过。提交代码前，再按顺序执行下面六项。任一项失败，先修复再继续；最后两项运行已构建的 CLI，所以必须先构建。

```bash
npm run lint
npm run test:ci
npm run test:release-tools
npm run build
npm run test:compat:v1
npm run test:e2e
```

| 命令                         | 执行内容                                               |
| ---------------------------- | ------------------------------------------------------ |
| `npm run lint`               | 检查源码是否符合 ESLint 规则                           |
| `npm run test:ci`            | 执行单元测试，检查覆盖率，结束后退出                   |
| `npm run test:release-tools` | 测试版本计算、发布校验、包校验和失败重试逻辑           |
| `npm run build`              | 生成词条、编译 TypeScript、复制运行时资源              |
| `npm run test:compat:v1`     | 检查构建后的 CLI 命令、参数、帮助、配置读取和退出码    |
| `npm run test:e2e`           | 启动 CLI 进程，使用本地模拟 API 验证交互和完整命令操作 |

`npm test` 是持续运行的交互式测试入口，不能代替上述六项检查。只修改 Markdown 时，本地检查格式、链接和命令示例即可，不必执行整套代码测试；创建 PR 后 GitHub 仍会运行 CI。

### 只提交本次改动

下面仍以登录修复为例，文件名按实际改动替换。`git add` 将指定文件加入暂存区，`git diff --cached` 显示即将提交的内容。确认只包含本次改动，不含凭据、构建目录、测试报告或临时辅助脚本后再提交。

```bash
git status --short
git diff
git add -- src/commands/login/index.ts tests/commands/login.test.ts
git diff --cached
git commit -m "fix: validate empty login credentials"
git push -u origin HEAD
```

首次推送后，`git push -u origin HEAD` 会设置当前分支的推送目标。后续修改只需继续提交，再运行 `git push`。

PR 说明可使用下面的格式。只记录实际执行过的检查，未执行的项目写明原因。

```text
解决的问题 —— 复现命令、原来的结果和期望结果
改动后的行为 —— 输入、输出、退出码和兼容性变化
验证结果 —— 实际执行的命令、系统、Node 版本及通过或失败项
未验证项 —— 原因、影响和需要维护者补验的内容
```

### 审查与合并

1. 打开 PR 的 **Checks**，确认检查对应最新提交。等待 `CI Gate` 成功；若页面另有 CodeQL 安全扫描和 `license/cla` 贡献协议检查，也需处理。CLA 要求签署时，打开它提供的链接完成签署。fork 的 **Approve and run** 只是批准执行测试，不是批准合并或发布。
2. 若 GitHub 提示目标分支已更新，在工作区干净时留在自己的工作分支，按身份执行下面一组命令，将最新 `master` 合入当前分支。紧急热修的目标是 `release/$VERSION`，应改用 `git fetch origin` 和 `git merge "origin/release/$VERSION"`。

   ```bash
   # 内部开发者，同步上游 master
   git fetch origin
   git merge origin/master
   ```

   ```bash
   # 第三方贡献者，同步上游 master
   git fetch upstream
   git merge upstream/master
   ```

3. 如出现冲突，运行 `git status` 查看文件列表。逐个打开文件，确认要保留的内容，删除 `<<<<<<<`、`=======`、`>>>>>>>` 冲突标记。用 `git add -- 文件路径` 标记已解决，再执行 `git merge --continue`。重新自测并 `git push`，等待新检查，并请审查人复核最新提交。
4. 审查人在 **Files changed → Review changes** 选择 **Approve → Submit review**。检查通过、审查讨论处理完、作者之外的维护者批准后，由有合并权限的人点击 **Merge pull request → Confirm merge**。这些条件是否由 GitHub 强制要求，取决于仓库规则；维护者仍应按团队约定执行。
5. 合入 `master` 后，维护者检查新提交的 CI。若连续合并使旧运行取消，确认最新提交包含本次改动，再查看最新运行的结果。

## CI 测试清单

### 什么时候自动执行

| 操作                                      | GitHub 执行的检查                                                  |
| ----------------------------------------- | ------------------------------------------------------------------ |
| 推送普通工作分支，但未创建 PR             | 不单独启动项目 CI                                                  |
| 创建、重新打开 PR，或向已有 PR 推送新提交 | 检查该 PR 合入目标分支后的代码，目标也可以是热修的 `release/` 分支 |
| 合并或推送到 `master`                     | 检查 `master` 上的实际提交                                         |
| 手动运行 `Prepare beta`                   | 只查询版本并给出建议                                               |
| 手动运行 `Release`                        | 执行发布校验、完整 CI、包校验和试装，然后发布                      |

向同一个 PR 推送新提交后，旧的日常 CI 会被取消，改为检查新提交。不要用旧提交的成功结果判断新提交是否可以合并。合并队列的 `merge_group` 事件也会执行检查。

### 日常 CI 检查什么

普通 PR 和 `master` 的日常检查在同一个 `CI Gate` 作业、同一台 Ubuntu 机器上执行：

1. 依次使用 Node.js 18、20、22、24。每个版本安装依赖，执行 ESLint、单元测试、发布工具测试、构建和打包。
2. 使用 Node.js 22，验证不同包管理器安装后能否启动 CLI。
3. 使用 Node.js 24，执行命令兼容性测试和 Linux 上的完整操作测试。
4. PR 涉及平台相关文件时，等待对应 macOS 或 Windows 测试通过。

| 检查名称                        | 实际检查内容                                                                                     | 命令或范围                                                                               |
| ------------------------------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| 安装和 ESLint                   | 依赖是否能按锁文件安装，源码是否符合检查规则                                                     | `npm ci`、`npm run lint`                                                                 |
| 单元测试                        | 登录、初始化、构建、部署、路由、配置和进程处理等逻辑                                             | `npm run test:ci`                                                                        |
| 发布工具测试                    | 版本建议、提交匹配、包内容校验、重复发布和重试                                                   | `npm run test:release-tools`                                                             |
| 构建和打包                      | 生成词条、编译源码、复制资源、生成 npm 安装包                                                    | `npm run build`、`npm pack`；不会上传 npm                                                |
| 安装验证（Install smoke tests） | 安装包能否安装，命令能否启动                                                                     | npm 本地、npm 全局、npm exec、Yarn Classic 本地、pnpm 本地、pnpm 全局、Bun 本地，共 7 种 |
| 命令兼容性测试（契约测试）      | 命令和选项是否仍存在，参数校验、配置优先级和退出码是否符合预期                                   | `npm run test:compat:v1`                                                                 |
| 完整操作测试（离线 E2E）        | 启动真实 CLI 进程，验证登录、退出、取消输入、配置编辑器、env/secret 等操作；API 使用本地服务模拟 | `npm run test:e2e`；不访问真实 ESA                                                       |

安装验证中，npm exec 检查 `esa --version`，其他 6 种检查 `esa` 和 `esa-cli` 两个入口。

CI 对测试报告有明确要求：每组单元测试至少 353 项，契约测试至少 264 项，每个平台的离线 E2E 至少 16 项。三类报告都必须存在，全部用例通过，没有跳过或待实现的用例。单元测试还要求语句和行覆盖率各不低于 31%，分支不低于 27%，函数不低于 23%。这些是当前配置的下限，不是测试总数；以本次运行结果为准。

### 什么时候追加 macOS 或 Windows

平台由改动文件的路径自动选择，开发者不用手动指定。只改文档时仍运行 Ubuntu 检查，但不追加 macOS 或 Windows。

| 改动路径示例                                                                      | 追加平台         |
| --------------------------------------------------------------------------------- | ---------------- |
| 仅 `doc/`、`docs/` 文档                                                           | 无               |
| `src/commands/dev/ew2/`、`src/utils/installEw2.ts`、安装目录的 `.sh`              | macOS            |
| `src/commands/dev/mockWorker/`、`src/utils/download.ts`、安装目录的 `.ps1`        | Windows          |
| `package.json`、`package-lock.json`、`bin/`、共享构建、文件操作或进程启动相关路径 | macOS 和 Windows |

这是示例，完整规则见[平台选择脚本](https://github.com/aliyun/alibabacloud-esa-cli/blob/master/.github/actions/select-platforms/action.yml)。同时修改多个相关路径时，会执行这些路径所需的全部平台测试。

不超过 3,000 个变更文件的 PR，由独立的 [PR platform tests](https://github.com/aliyun/alibabacloud-esa-cli/actions/workflows/pr-platforms.yml) 工作流选平台并执行补充测试。每个选中的平台使用 Node.js 24，完成构建、单元测试和离线 E2E。`CI Gate` 等待当前 PR 对应的合并提交结果，最多等待 120 分钟。超过 3,000 个文件的 PR 和合并队列事件由主 CI 工作流读取完整 Git 差异并直接执行所需平台测试。

### 发布时有哪些额外检查

每次 beta、正式版和热修发布，都会使用 Ubuntu、macOS、Windows，各自验证 Node.js 18、20、22、24，共 12 组。每组执行安装、ESLint、单元测试、发布工具测试、构建和打包。

此外还执行 Ubuntu 上的 7 种安装验证、Node.js 24 契约测试，以及三个系统各一组 Node.js 24 离线 E2E。发布时关闭缓存，并在 CI 通过后单独校验和试装最终安装包。

默认 PR 和 Release 不执行 6 项真实 ESA 用例，也不创建云端测试资源。若要验证真实账号权限、云端资源操作或 staging 部署，由维护者按[真实 ESA 验证步骤](https://github.com/aliyun/alibabacloud-esa-cli/blob/master/doc/GITHUB_SETUP_AND_RELEASE.md#5-按需单独验证真实-esa)配置专用测试身份，单独运行 `npm run test:integration:v1` 并清理临时资源。默认发布成功不代表真实云端验证已完成。

### 查看结果和处理失败

1. 打开 **PR → Checks → CI Gate → Details**，确认是最新提交的运行。
2. 有失败时展开第一个失败步骤，查看报错和执行命令。
3. 若在等待 macOS 或 Windows，打开同一 PR 对应的 **PR platform tests**，查看是否等待审批、机器分配或已有失败。
4. 需要报告时，从对应运行的 **Summary → Artifacts** 下载 `contract-test-report` 或 `e2e-test-report-系统名`；补充平台的报告在对应补测运行中。

| 状态                       | 处理方法                                                                                                            |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `Queued` / `Pending`       | 查看等待原因。等待 runner 表示 GitHub 尚未分配执行机器；等待审批则请维护者处理                                      |
| `Skipped`                  | 发布专用作业和未选中的平台在普通 PR 中跳过是正常的；但 `CI Gate` 必须实际执行并成功。测试套件内部跳过用例会导致失败 |
| `Cancelled`                | 有新提交时看新运行；若最新提交需要的检查被取消，查明原因后重跑                                                      |
| `Failure`                  | 代码问题修复后推送原分支；临时网络故障可在原运行点击 **Re-run jobs → Re-run failed jobs**                           |
| `CI Gate` 等待或因补测失败 | 先处理当前 PR 的 **PR platform tests**。补测成功后，若 `CI Gate` 已失败，还要重跑失败的 `CI Gate`                   |

## 首次配置

本节只由发布维护者在首次启用发布或调整授权时执行，不需要每次发布都重做。普通开发者和只查询建议版本的人可以跳过。

### 第 1 步：确认工作流已合入 master

上游 **Actions** 页面应能找到 `CI`、`Prepare beta` 和 `Release`。手动运行工作流需要上游写权限，且工作流文件必须已经存在于默认分支。若本地仍在旧工作分支，可能没有最新文件；不要据此判断上游未实现这些流程。

### 第 2 步：检查 npm-release 环境

仓库管理员打开 **Settings → Environments → npm-release**，没有时创建该环境。它用于控制发布作业是否需要审批，以及允许哪些分支发布。

按团队要求配置审批人、**Prevent self-review** 和 `release/*` 分支限制。必须打开页面检查实际设置：仅在 YAML 中填写环境名，不会自动设置审批规则。没有审批规则时，前置检查通过后会直接执行发布。

默认发布不使用 `esa-integration`，也不需要在这里配置 ESA 测试账号。

### 第 3 步：允许 GitHub Actions 发布 npm 包

由 npm 包维护者登录 [esa-cli 包页面](https://www.npmjs.com/package/esa-cli)，进入 **Settings → Trusted publishing → Add trusted publisher → GitHub Actions**，按下表填写并保存。该绑定允许指定的 GitHub 工作流通过短期 OIDC 身份发布包，不需要在仓库里填写长期 `NPM_TOKEN`。

| npm 设置项           | 填写内容                                                                        |
| -------------------- | ------------------------------------------------------------------------------- |
| Organization or user | `aliyun`                                                                        |
| Repository           | `alibabacloud-esa-cli`                                                          |
| Workflow filename    | `release.yml`，只填文件名                                                       |
| Environment name     | `npm-release`                                                                   |
| Allowed actions      | 勾选允许直接执行 `npm publish`。仅允许 `npm stage publish` 无法完成本项目的发布 |

保存后检查 npm 页面显示的授权状态和首次使用期限。若授权过期，按页面提示重新创建。具体设置以 [npm Trusted publishing 说明](https://docs.npmjs.com/trusted-publishers/)为准。

### 第 4 步：启用发布

前面设置确认完成后，在上游 **Settings → Secrets and variables → Actions → Variables → New repository variable** 创建 `RELEASE_ENABLED`，值填小写 `true`；已有时编辑它。这是普通仓库变量，不是 Secret。

该值为空或不等于 `true` 时，Release 会在发布候选检查阶段停止。设为 `true` 只允许发布流程继续，不会立即发布，也不会取消环境审批要求。

## 查询建议版本

只想知道下一个 beta 版本号时，执行本节即可，不需要准备发布分支。

1. 打开 [Actions → Prepare beta](https://github.com/aliyun/alibabacloud-esa-cli/actions/workflows/prepare-beta.yml)，点 **Run workflow**，分支选 `master`。
2. 根据下表选择 `bump`。
3. 点击弹窗中的 **Run workflow**，打开新生成的运行。
4. 在 **Summary → Suggested beta** 查看建议的完整版本号、计算依据和已占用的最大 beta 序号。

| `bump`     | 什么时候选                               | 假设 latest 为 `1.0.14` 时的目标                      |
| ---------- | ---------------------------------------- | ----------------------------------------------------- |
| `continue` | 继续验收当前 npm beta；它必须高于 latest | 若 beta 为 `1.0.15-beta.1`，继续准备 `1.0.15` 的 beta |
| `patch`    | 从当前正式版开始，准备兼容的问题修复     | `1.0.15-beta.N`                                       |
| `minor`    | 从当前正式版开始，准备兼容的新功能       | `1.1.0-beta.N`                                        |
| `major`    | 从当前正式版开始，准备不兼容变更         | `2.0.0-beta.N`                                        |

`N` 由工作流计算，不由操作者填写。它检查 npm 已发布版本、`master` 的包版本、`prepare/` 和 `release/` 分支、打开的 PR 和 Git 版本标签。目标版本没有已占用 beta 序号时，从 `beta.1` 开始；否则取最大序号加一。

例如，目标是 `1.0.15`，只有 `1.0.15-beta.1` 已占用时，建议 `1.0.15-beta.2`。如果另一个准备分支已经使用 `beta.2`，建议会继续增加序号。

没有高于 `latest` 的当前 npm beta 时，不能用 `continue`，应按改动范围选 `patch`、`minor` 或 `major`。若目标正式版已被使用，或建议版本不高于当前 npm 通道及 `master` 包版本，工作流会报错，需先核对已有发布或准备中的版本。

看到建议后，本次查询完成。工作流不会预留版本号，也不会提交代码或发布包；真正准备发布前仍需确认完整版本并重新检查是否已被占用。

## 发布 beta

本节由发布维护者执行。`1.0.15-beta.2` 仅用于演示，不是本次发布建议。实际操作前：

- 要发布的功能已合入 `master`，对应 CI 通过。
- 已与 Kinice 确认本次完整版本号，不直接使用示例或工作流建议。
- 工作区干净，`origin` 指向上游，首次配置已完成。
- 没有另一轮发布正在执行。

整个 beta 发布分四步：提交版本准备 PR、确定发布提交、启动 Release、验收结果。前两步不会上传 npm 包；第三步启动实际发布。

### 1 提交版本准备 PR

先执行以下查询。`dist-tags` 显示当前正式版和 beta，`versions` 显示已发布版本列表。目标版本如果已存在，不再作为新版本使用；先核对既有发布记录，再重新确认版本。

```bash
git status --short
npm view esa-cli dist-tags --json --registry=https://registry.npmjs.org
npm view esa-cli versions --json --registry=https://registry.npmjs.org
```

确定版本后，在同一个终端设置 `VERSION` 并执行下面的命令。这会从最新 `master` 创建版本准备分支、安装依赖，并更新版本文件。

```bash
VERSION='1.0.15-beta.2'
git fetch origin
git switch --no-track -c "prepare/$VERSION" origin/master
npm ci
npm run release:prepare -- "$VERSION"
git status --short
```

`release:prepare` 只做以下修改，不会提交 Git、创建标签或发布：

1. 更新 `package.json` 的版本。
2. 更新 `package-lock.json` 的包版本字段。
3. 创建 `doc/releases/$VERSION.md` 发布说明。

目标版本必须高于当前包版本，同名说明文件不能已存在。脚本失败时先检查原因，不要反复执行或删除原说明来绕过检查。

打开新说明文件，保留 `Changes` 和 `Compatibility` 章节，填写用户能看到的变化、兼容性影响和具体迁移步骤。确实没有迁移要求时说明原有命令和配置可继续使用。删除全部 `TODO` 和“待填写”，然后提交：

```bash
git add -- package.json package-lock.json "doc/releases/$VERSION.md"
git diff --cached
git commit -m "chore: prepare esa-cli $VERSION"
git push -u origin HEAD
```

在 GitHub 创建 PR：`base` 选 `master`，`compare` 选 `prepare/$VERSION`。等待检查和维护者审查通过后合并，再等待 `master` 上包含这次版本变更的提交通过 CI。

本步骤完成标准：`master` 已包含正确版本和完整说明，对应 CI 成功。不要把准备分支的提交号当作合入 `master` 后的提交号，两者可能不同。

### 2 固定本次要发布的提交

本步骤将本次发布绑定到一个确定提交，避免发布时误用后续代码。

打开 **Actions → CI**，找到刚才通过的 `master` 运行，点击提交链接，复制完整的 40 位 SHA。将 `FULL_40_CHARACTER_SHA` 替换为它；如果换了终端，先重新设置 `VERSION`，再执行：

```bash
git fetch origin
CANDIDATE_SHA='FULL_40_CHARACTER_SHA'
git show --no-patch --format='%H %s' "$CANDIDATE_SHA"
git branch -r --contains "$CANDIDATE_SHA"
git show "${CANDIDATE_SHA}:package.json" | grep '"version"'
git ls-remote --heads origin "refs/heads/release/$VERSION"
```

核对结果后才能创建分支：

- `git show` 显示的完整提交号与复制的 SHA 一致。
- `git branch -r --contains` 的输出包含 `origin/master`。
- 该提交的 `package.json` 版本等于 `VERSION`。
- `git ls-remote` 查询成功且无输出，说明远端没有同名发布分支。已有时检查 SHA，相同可复用并跳过创建命令，不同则停止并查明原因。

确认本地也没有同名分支后，从该提交创建并推送：

```bash
git switch -c "release/$VERSION" "$CANDIDATE_SHA"
git push -u origin "release/$VERSION"
git ls-remote --heads origin "refs/heads/release/$VERSION"
```

最后一行应返回 `release/$VERSION` 和它的 40 位 SHA，SHA 必须等于 `CANDIDATE_SHA`。本步骤完成后，远端发布分支已指向本次确定提交，npm 包尚未发布。不要直接修改或强推该分支来替换候选。

### 3 手动运行 Release

点击弹窗中的 **Run workflow** 会启动实际发布。没有环境审批规则时，检查通过后就会上传 npm 包。只查询版本、只验证 CI，或尚未取得发布确认时，不执行本步骤。

1. 打开上游 [Actions → Release](https://github.com/aliyun/alibabacloud-esa-cli/actions/workflows/release.yml)，点击右侧 **Run workflow** 打开参数表单。
2. 在 **Use workflow from** 选择本次 `release/$VERSION` 分支，不选 `master` 或准备分支。
3. 按下表填写参数。发布 beta 时使用 beta 列；正式版和热修列供后续章节使用。版本号不带 `v`，只有 Git 标签使用 `v` 前缀。
4. 核对分支名中的版本、`version`、包及锁文件版本一致，`commit` 等于所选分支的完整 SHA。
5. 确认发布授权和参数无误、没有其他发布正在执行，再点击弹窗中的 **Run workflow**。

| 输入              | beta 示例                      | 正式版示例                 | 热修示例                                 |
| ----------------- | ------------------------------ | -------------------------- | ---------------------------------------- |
| Use workflow from | `release/1.0.15-beta.2`        | `release/1.0.15`           | `release/1.0.16`                         |
| `version`         | `1.0.15-beta.2`                | `1.0.15`                   | `1.0.16`                                 |
| `commit`          | 本次 beta 分支顶端的 40 位 SHA | 正式版分支顶端的 40 位 SHA | 热修 PR 合入目标分支后的 40 位 SHA       |
| `release_type`    | `beta`                         | `stable`                   | `hotfix`                                 |
| `source_version`  | 留空                           | `1.0.15-beta.2`            | `1.0.15`                                 |
| `reason`          | 留空                           | 留空                       | 填本次紧急原因，如“修复正式版启动即退出” |

### 4 检查发布进度并验收

打开新生成的 Release 运行，按顺序查看：

| Actions 阶段               | 自动执行的内容                                                            | 需要确认                                                     |
| -------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Validate release candidate | 检查发布开关、仓库、分支、SHA、版本、说明及来源                           | 所选提交和版本正确；beta、正式版候选已包含在 `master` 中     |
| verify                     | 关闭缓存，执行三系统、四个 Node 版本的完整 CI                             | 所有必跑检查通过                                             |
| Verify final npm package   | 生成安装包和发布记录，校验包内容，在干净目录试装                          | 版本和两个命令入口正确；`deploy --help` 包含 `--environment` |
| Publish verified package   | 下载已验证的同一个包，发布 npm，查询发布结果，再创建标签和 GitHub Release | npm 发布和 GitHub 记录均成功                                 |

若发布作业显示 **Waiting**，说明环境要求审批。指定审阅人点击 **Review deployments**，核对版本、SHA 和最终包，选择 `npm-release` 后批准。没有该提示时不需要额外审批点击，工作流会按当前环境规则执行。

在 **Summary → Artifacts → release-package** 可下载本次安装包、说明和 `manifest.json`。manifest 记录版本、提交号、安装包文件名及校验值；正式版和热修还记录来源版本。发布作业使用这份已校验的包，不重新构建。

工作流成功后仍需执行[发布后验收](#发布后验收)，不能只看到 npm 上传成功就结束。

## 正式版与紧急热修

正式版和热修必须填写 `source_version`，说明从哪个已发布版本继续发布。来源必须同时满足：

- npm 能查询到该版本，且它是当前对应安装标签指向的版本：正式版使用当前 `beta`，热修使用当前 `latest`。
- 上游存在对应 `v版本号` Git 标签，且指向的提交与发布记录一致。
- 对应 GitHub Release 已公开发布，不是草稿，并有本流程生成的 `manifest.json`，其中包校验值与 npm 一致。

仅有 npm 版本号不够。历史版本缺少这些记录时，先通过本流程发布新 beta、验收并转正式版，之后才可将该正式版作为热修来源。不要直接补造来源记录来绕过检查。

### 将 beta 转为正式版

例如，将已验收的 `1.0.15-beta.2` 发布为 `1.0.15`。正式版只能来自同一目标版本的 beta，不可从 `1.0.15-beta.2` 直接发布 `1.1.0`。

**第 1 步：确认来源。** 执行 npm 查询，确认 `beta` 指向要转正式版的版本，并在 [GitHub Releases](https://github.com/aliyun/alibabacloud-esa-cli/releases) 核对来源附件和验收结论。

```bash
npm view esa-cli dist-tags --json --registry=https://registry.npmjs.org
```

**第 2 步：准备正式版本号。** 按[版本准备 PR](#1-提交版本准备-pr)中的步骤操作到推送准备分支为止，先不要合并。将示例版本换成本次正式版本，例如 `VERSION='1.0.15'`。从 `origin/master` 创建 `prepare/$VERSION`，运行 `release:prepare`，填写说明并提交。这次只调整版本和说明，不增加代码变更。

**第 3 步：检查与来源 beta 的差异。** 在准备分支提交完成后执行：

```bash
SOURCE_VERSION='1.0.15-beta.2'
git fetch origin --tags
git diff --name-only "v$SOURCE_VERSION" HEAD
git diff "v$SOURCE_VERSION" HEAD -- package.json package-lock.json
```

允许变化仅限 `package.json`、`package-lock.json` 中的版本字段、`CHANGELOG.md` 和新建的 `doc/releases/$VERSION.md`。第二条 diff 用于确认包配置和依赖没有变化。若还有源码、依赖、构建配置或其他文件变化，先发布并验收新 beta，不直接转正式版。

**第 4 步：合并并发布。** 差异符合要求后，向 `master` 提交版本准备 PR，等检查和维护者审查通过后合并。等 `master` 上的 CI 通过，再按[固定候选提交](#2-固定本次要发布的提交)创建 `release/$VERSION`。按[发布输入表](#3-手动运行-release)的正式版列启动 Release，`release_type=stable`，`source_version` 填上述来源 beta，`reason` 留空。正式版会重新执行完整 CI 和最终包试装，不因为 beta 已通过而省略检查。

**第 5 步：验收。** 执行[发布后验收](#发布后验收)，确认 npm `latest` 指向新正式版。

当前 beta 转正式版前，`master` 只合入本轮修复，下一轮功能留在各自开发分支。已发布 beta 需要代码修复时，先使用更高的 beta 序号重新发布和验收。

### 紧急修复当前正式版

热修用于当前正式版的紧急问题，不包含 `master` 上尚未发布的新功能。例如，当前 `latest` 为 `1.0.15` 时，热修必须使用下一补丁版本 `1.0.16`。

**第 1 步：确认当前正式版。** 执行 `npm view esa-cli dist-tags --json --registry=https://registry.npmjs.org` 并核对 GitHub Releases，确认来源符合本节开头要求，和 Kinice 确认目标版本及紧急原因。

**第 2 步：从正式版标签创建分支。** 工作区干净后，先用 `git ls-remote --heads origin "refs/heads/release/1.0.16"` 确认远端没有同名分支。本地也没有同名分支时执行：

```bash
SOURCE_VERSION='1.0.15'
VERSION='1.0.16'
git fetch origin --tags
git switch -c "release/$VERSION" "v$SOURCE_VERSION"
git push -u origin "release/$VERSION"
git switch -c "hotfix/$VERSION"
npm ci
```

此时 `release/$VERSION` 指向来源正式版，`hotfix/$VERSION` 是实际修改的工作分支。

**第 3 步：修复问题并准备版本。** 在 `hotfix/` 分支修改代码、补充测试，执行[六项本地检查](#修改和验证)。然后运行下面的命令，更新版本并生成说明；填写实际修复和兼容性内容，删除 TODO。

```bash
npm run release:prepare -- "$VERSION"
```

用 `git add -- 实际源码路径 实际测试路径` 加入本次修复文件，再加入版本和说明。执行 `git diff --cached`，确认暂存区包含完整修复、测试、版本和说明后提交：

```bash
git add -- package.json package-lock.json "doc/releases/$VERSION.md"
git diff --cached
git commit -m "fix: prepare emergency patch $VERSION"
git push -u origin HEAD
```

**第 4 步：将修复 PR 合入发布分支。** 创建 PR，`base` 选 `release/$VERSION`，`compare` 选 `hotfix/$VERSION`。这次不合入 `master`。CI 和作者之外的维护者审查通过后合并，再取得发布分支的完整 SHA：

```bash
git fetch origin
git rev-parse "origin/release/$VERSION"
```

**第 5 步：发布并验收。** 按[发布输入表](#3-手动运行-release)的热修列启动 Release，选择 `release/$VERSION`，`commit` 填刚取得的 SHA，`release_type=hotfix`，`source_version` 填当前正式版，`reason` 填 1 至 1,000 个字符的紧急原因。热修也执行完整 CI 和包试装。成功后执行[发布后验收](#发布后验收)。

**第 6 步：将修复合回 master。** 从最新的 `origin/master` 新建工作分支，将已发布的热修标签合入该分支，保留修复历史。确认工作区干净、`VERSION` 仍是本次热修版本后执行下面的命令。

```bash
git fetch origin --tags
git switch --no-track -c "sync/hotfix-$VERSION" origin/master
git merge "v$VERSION"
```

在这个工作分支解决冲突并自测，不改动已发布的 `release/$VERSION`。运行 `git push -u origin HEAD`，向 `master` 提 PR。检查和审查通过后使用合并提交保留热修历史，再检查合并后的 CI。若原本正在准备 `1.0.16-beta.N`，热修已使用 `1.0.16` 正式版本，应改用 `1.0.17-beta.1` 重新发布和验收，不能再将原 beta 转为已发布的 `1.0.16`。

## 发布后验收

本节由发布维护者在 Release 成功后执行。它检查 npm 版本和安装标签、GitHub 发布记录以及实际安装结果，不创建 ESA 资源，也不部署应用。

### 第 1 步：查询公开发布结果

设置实际版本并执行：

```bash
VERSION='1.0.15-beta.2'
npm view esa-cli dist-tags --json --registry=https://registry.npmjs.org
npm view "esa-cli@$VERSION" version dist.integrity --registry=https://registry.npmjs.org
git ls-remote --tags origin "refs/tags/v$VERSION"
```

确认 npm 能查到目标版本。beta 发布后，`beta` 应指向新版本，`latest` 保持原正式版；正式版和热修发布后，`latest` 应指向新版本。

### 第 2 步：核对 GitHub 记录

打开 [GitHub Releases](https://github.com/aliyun/alibabacloud-esa-cli/releases)，找到本次 `v版本号` 记录，例如 `v1.0.15-beta.2`：

- 正文包含发布说明，附件包含 `esa-cli-$VERSION.tgz` 和 `manifest.json`。确认记录已公开发布，beta 标为 **Pre-release**。
- Git 标签对应提交、manifest 的 `sha` 与本次 Release 输入的 `commit` 一致。
- npm 查询返回的 `dist.integrity` 与 manifest 的 `integrity` 完全一致。这是安装包内容的校验值，不是提交号。

### 第 3 步：安装确切版本并启动 CLI

在同一终端创建临时目录，安装刚发布的指定版本。它不替换全局 CLI，也不会修改当前仓库的依赖。

```bash
CHECK_DIR=$(mktemp -d)
npm install --prefix "$CHECK_DIR" --registry=https://registry.npmjs.org "esa-cli@$VERSION"
"$CHECK_DIR/node_modules/.bin/esa" --version
"$CHECK_DIR/node_modules/.bin/esa-cli" --version
"$CHECK_DIR/node_modules/.bin/esa" deploy --help --skip-update-check
```

`esa` 和 `esa-cli` 都应输出 `VERSION` 对应版本，`deploy --help` 应包含 `--environment`。这里仅显示帮助，不会执行部署。检查完后，可清理 `CHECK_DIR` 指向的临时目录，先确认路径无误。

以上三步均正确才算发布验收完成。它证明包及发布记录一致、指定版本可安装和启动，不等于所有实际云端操作已验证。

### 发布失败时怎么处理

先打开原来的 **Actions → Release → 失败运行**，找到失败阶段。若已经进入 `Publish verified package`，先执行上述公开结果查询：工作流失败不一定表示 npm 没收到包。

| 失败位置       | 先检查什么                                                                     |
| -------------- | ------------------------------------------------------------------------------ |
| 候选校验       | `RELEASE_ENABLED`、所选分支、完整 SHA、包及锁文件版本、说明和来源              |
| 完整 CI 或试装 | 第一个失败步骤和实际报错，区分代码问题与临时网络故障                           |
| npm 授权       | Trusted Publisher 的仓库、`release.yml`、`npm-release`、直接发布权限及有效状态 |

临时故障可在原运行点击 **Re-run jobs → Re-run failed jobs**。需要修改代码或版本文件时，通过相应 PR 修复并重新验证，不直接修改发布分支，也不强推。已发布 beta 需要代码修复时准备更高序号的新 beta。

#### npm 已有同版本，但 GitHub Release 未完成

只有以下条件全部满足，才在原运行重跑失败作业：

1. npm 的 `dist.integrity` 与原 `manifest.json` 一致，确认已上传的是同一份包。
2. 标签不存在或指向本次正确提交，没有同版本残留草稿。
3. 原运行的 `release-package` 仍可下载。该产物保留 14 天。

发布脚本会识别已上传的同一份包，不重复上传，继续创建缺失的发布记录。不要另启动一次新运行、重新构建后将它当作原产物恢复。

遇到同版本包内容不同、标签指向其他提交、残留草稿、已公开 Release 缺附件或原产物过期时，停止自动重试，由维护者核对原始记录并处理。禁止覆盖已发布 npm 版本或移动已有版本标签。

#### 中止发布

在该次运行中点击 **Cancel workflow**，随后检查 npm 是否已经收到包。将 `RELEASE_ENABLED` 改为 `false` 只会阻止后续候选通过开关检查，不能自动停止已通过该检查的运行，也不能撤销已发布版本。

更多细节见[贡献指南](https://github.com/aliyun/alibabacloud-esa-cli/blob/master/CONTRIBUTING.md)、[开发与发布指南](https://github.com/aliyun/alibabacloud-esa-cli/blob/master/doc/DEVELOPMENT_AND_RELEASE.md)、[GitHub 配置手册](https://github.com/aliyun/alibabacloud-esa-cli/blob/master/doc/GITHUB_SETUP_AND_RELEASE.md)和[发布说明约定](https://github.com/aliyun/alibabacloud-esa-cli/blob/master/doc/releases/README.md)。
