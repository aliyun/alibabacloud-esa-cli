---
name: esa-cli-dev
description: 在 aliyun/alibabacloud-esa-cli 做日常协作开发。用 Git 建分支和提交，用 GitHub CLI（gh）识别权限、处理个人 fork、创建或更新 PR、查看 CI。适用于内部开发者和外部贡献者，不用于合并或发布。
---

# ESA CLI 协作开发

按用户指定的终点执行。只查状态就只读，只建本地分支就停在建分支后，只推送就核对远端提交后停止。开发请求不自动推送。明确要求提 PR 时，可提交并推送范围清楚的本次改动，遵守用户对提交、推送或等待的限制。只要 PR 草稿文字时在对话中给出，明确要在 GitHub 建 Draft PR 时才加 `--draft`。不使用 `gh pr create --dry-run` 来模拟，它仍可能推送。

普通 PR 面向 `aliyun/alibabacloud-esa-cli` 的 `master`。不直接推送 master，不操作 `prepare/`、`release/`、版本热修分支或标签，不合并 PR、不发布。遵循仓库的 [贡献指南](../../../CONTRIBUTING.md)、[开发指南](../../../doc/DEVELOPMENT_AND_RELEASE.md) 和当前工作流。以下变量按实际情况赋值，逐步核对输出后再继续。

## 1. 确定仓库、账号和目标

在项目根目录查看 `git status --short --branch`、`git branch -vv`、`git remote` 和已有改动。逐个检查相关远端的 `git remote get-url --all "$remote"` 和 `git remote get-url --push --all "$remote"`，只展示脱敏后的主机和仓库名。核对 GitHub 主机、所有者和仓库，尤其留意单独的推送地址和多个远端。推送远端的读取地址和唯一推送地址要指向同一个 GitHub 仓库。若不一致或有多个推送地址，另选经核验的远端或暂停推送，保留现有配置。

只做本地工作不要求 GitHub 登录。需要 GitHub 时使用协作者自己的身份，登录失效时提示其在终端执行 `gh auth login --hostname github.com`，不索取令牌。以下 gh 命令以 github.com 为主机，检查并排除其他 `GH_HOST` 的影响。

```bash
repo=aliyun/alibabacloud-esa-cli
login=$(gh api user --jq .login)
gh api "repos/$repo" --jq '{full_name,default_branch,push:.permissions.push}'
```

将指向官方仓库的远端记为 `upstream` 变量。根据已有 PR、用户选择、远端和真实权限确定推送路径，不能单凭远端名称或用户名判断。

| 情况                         | 从哪里获取 master | 推送到哪里                 | PR 来源                                       |
| ---------------------------- | ----------------- | -------------------------- | --------------------------------------------- |
| 有上游写权限，在官方仓库开发 | 通常是 `origin`   | 同一官方远端               | `owner=aliyun`，`head="$branch"`              |
| 通过个人 fork 贡献           | 通常是 `upstream` | 个人 fork，通常是 `origin` | `owner="$login"`，`head="${login}:${branch}"` |

将选定的推送远端记为 `pushRemote`。保留已有 fork 路径，即使账号也有上游写权限。用 `gh api "repos/$fork" --jq '{full_name,parent:.parent.full_name,push:.permissions.push}'` 确认 fork 归当前账号、父仓库正确且可写，`fork` 取实际的 `所有者/仓库名`。

需要新建个人 fork 时，先确认用户已授权该公开操作，再运行 `gh repo fork "$repo" --clone=false --remote=false` 并核验。按需用 `git remote add` 补齐缺少的远端，例如 origin 已指向官方仓库时，给 fork 单独取名 `fork`。不要改写 origin 或使用内网镜像。查权限失败不等于没有写权限。

## 2. 新建或继续开发分支

新任务默认用 `codex/` 加简短英文主题，如 `codex/fix-login`，用户指定的普通分支名优先。将名称赋给 `branch`，确认名称合法后再将它用于命令。检查本地和目标远端同名分支，遇到已有工作先判断是否要继续。工作区有可能被带到新分支的无关修改、当前有未完成的合并或分支归属不清时，保留现场并说明冲突。不自动清理、暂存隐藏或重置他人的修改。

```bash
git check-ref-format --branch "$branch"
git fetch "$upstream" "refs/heads/master:refs/remotes/$upstream/master"
git switch --no-track -c "$branch" "refs/remotes/$upstream/master"
git status --short --branch
git rev-parse HEAD
```

核对新分支起点等于刚获取的上游 master。已有任务留在原开发分支。指定更新 PR 时，用给定的 `number` 执行第 5 节第一条命令。确认 PR 开放、目标为 master、来源仓库和分支正确、PR 的 SHA 与远端分支一致，再切换到对应分支。若已关闭或信息不符，停止更新，不另建 PR。用户要求同步 master 时，在干净的工作分支获取最新上游后执行 `git merge "refs/remotes/$upstream/master"`，处理冲突后重测。不要把当前开发分支反向合入 master。

## 3. 实现、验证和提交

先按需求查找入口、调用方、已有测试和文档。改动命令、默认值、交互或退出码时同步核对契约测试和 `docs/`，文案补齐中英文。依赖变化同步更新锁文件。只改 Markdown 时检查格式、链接、示例即可。代码自测建议用 Node.js 24，首次或锁文件变化时先运行 `npm ci`，再运行相关用例及以下检查。

```bash
npm run lint
npm run test:ci
npm run test:release-tools
npm run build
npm run test:compat:v1
npm run test:e2e
```

后两项使用本地构建结果。手动验证用 `node bin/enter.cjs --help --skip-update-check` 等本地入口。日常检查不需要 ESA 凭据，不做真实部署。检查失败先定位并修复本次引起的问题，无法执行的项记录原因，不能报为通过。

有提交授权时先检查 `git diff` 和 `git diff --cached`。只用 `git add --` 加本次明确的路径，混合修改按块选取，保留无关暂存内容。核对 `git diff --cached --check` 和实际待提交差异，不提交凭据、私有地址、构建产物、报告或临时文件。若有无关暂存内容，避免普通 `git commit` 一并带入。用简短英文标题提交，检查钩子改写后的最终提交，必要时重测。已有提交无需重复创建。

## 4. 推送和提 PR

用 `git branch --show-current` 确认当前分支等于 `branch`，按第 2 节仅执行 fetch 刷新上游引用，检查 `git log --oneline "$upstream/master..HEAD"` 和 `git diff "$upstream/master...HEAD"`。空差异、夹带无关提交或来源不明时不推送。检查目标远端同名分支和已有 PR，避免更新别人的分支、复用已合并的旧任务或重复提 PR。

```bash
git ls-remote --heads "$pushRemote" "refs/heads/$branch"
gh api --method GET "repos/$repo/pulls" -f state=all -f "head=${owner}:${branch}" --jq '.[] | {number,state,merged_at,html_url,base:.base.ref,source:.head.repo.full_name,sha:.head.sha}'
```

核对来源仓库全名和目标分支。若推送还会更新其他 PR，先说明影响并确认。远端已有分支时，确认它属于本任务，并将查到的 SHA 记为 `remoteSha`。执行 `git fetch "$pushRemote" "refs/heads/$branch"`，核对 `FETCH_HEAD` 仍是该 SHA，再用 `git merge-base --is-ancestor "$remoteSha" HEAD` 确认可快进。相同提交跳过推送，有分歧先处理，禁止强推。

```bash
git -c push.followTags=false push -u "$pushRemote" "HEAD:refs/heads/$branch"
git rev-parse HEAD
git ls-remote --heads "$pushRemote" "refs/heads/$branch"
```

两处 SHA 一致后再提 PR。已存在匹配的开放 PR 时，推送会自动更新它，沿用原编号直接到第 5 节复核。新建前再次查重。按仓库模板或“解决的问题、行为变化、验证结果、未验证项”准备标题 `title` 和正文临时文件 `bodyFile`，使用仓库外的安全临时路径，用完删除。只写实际结果，注明兼容性影响和关联 Issue。未授权时不代发评论、不请求审查。

```bash
gh pr create --repo "$repo" --base master --head "$head" --title "$title" --body-file "$bodyFile"
```

从返回链接取得 `number`。网络超时或结果不明时，先查远端 SHA 和 PR 列表确认实际结果，不盲目重试。遇到权限错误说明受阻操作，不切换身份绕过。

## 5. 核对结果

```bash
gh api "repos/$repo/pulls/$number" --jq '{html_url,state,draft,base:.base.ref,source:.head.repo.full_name,branch:.head.ref,sha:.head.sha}'
gh pr checks "$number" --repo "$repo" --json name,bucket,state,link
```

核对 PR 指向 master、来源和最新提交正确。只问进度就查一次。用户要求跟到完成时，检查注册后用 `gh pr checks "$number" --repo "$repo" --watch`，结束时复核最新 SHA 和检查项。没有检查、排队、等待维护者批准 fork 工作流或等待签署 CLA 都不能判为通过。没有开放 PR 时，单独推送普通开发分支不会启动上游 PR 检查。关注 `CI Gate`、按需平台检查及出现的 CodeQL 和 CLA，区分跳过和失败。失败时给出具体作业和链接。

汇报已执行的操作、分支与提交、验证通过/失败/跳过/未执行情况，以及适用的 PR 链接、CI 状态和下一步。合并前仍由作者之外的维护者审查。
