# Better Paseo Plus 维护手册

开发在 Git 仓库，运行在 `~/.paseo/local-plugins/better-paseo-plus`。切换开发分支不会改正在运行的插件。原版是独立安装，保持停用即可，不要用市场命令更新本地 Plus。

## 新电脑准备

项目保留上游 npm 锁文件和 npm 版本声明。使用 Node 26、Git、Python 3.9+ 标准库；部署还需要本机 Paseo CLI、macOS 或 Linux。下列命令在私有仓库根目录运行。首次克隆后补上社区远程（如果已经存在请用 `git remote -v` 核对）。

```sh
git remote add upstream https://github.com/RoundRedDot/better-paseo.git
git remote set-url --push upstream DISABLED
git config remote.pushDefault origin
npm ci --ignore-scripts
npm run verify:plus
```

私有仓库是 `origin`；只向它推送自己的分支与 Plus 版本标签。不要使用 `git push --mirror` 或 `git push --tags`。设置页命令默认查找 `~/Documents/GitHub/better-paseo-plus`；另选路径时在执行命令的终端设置 `BETTER_PASEO_PLUS_REPO`。不要把任何运行数据、设置、.env、依赖目录或 ZIP 提交到 Git。

## 日常 DIY

1. 从干净的 `main` 新建 `feat/<功能名>`。新增功能优先放到 `client/plus/` 或 `server/plus/`，在社区文件保留最小接入点。现有功能按需迁移，避免大规模重排源码。
2. 测试放 `tests/plus/`，按功能独立提交，使用 Conventional Commits。需要提交前执行 `npm run test:plus`、`git diff --check`。
3. 合并前跑 `npm run verify:plus`。通过后切回 main，使用 `git merge --ff-only feat/<功能名>`（若 main 已前进，先整合 main 并重测）。只部署已提交的干净 main。

## 同步社区

```sh
npm run upstream:check
npm run upstream:sync
```

检查只更新隔离的社区标签引用。只接受数字稳定标签与一致的版本、构建号、提交历史，不拿上游主分支的未发布提交上线。已是最新时不建分支。合并时，脚本从 main 新建 `sync/X.Y.Z`，保留双亲历史，更新 `server/plus-base.json`。设置页传入的市场提交与稳定标签不一致时会拒绝。

- **有冲突**：查看 `git status`，同时保留社区修复和 DIY 入口，核对脚本、插件 ID、数据目录、服务端 RPC 和测试。检查暂存差异，逐个 `git add`，再运行 `node scripts/plus/upstream.mjs continue`。不要用整份 ours/theirs 覆盖共用文件。
- **中止**：合并未提交时执行 `git merge --abort && git switch main`。临时分支不会被自动删除，重试前先将它改名保存。
- **合并成功**：先 `git diff main...HEAD`，重点检查脚本、CI、依赖和新增网络访问。审查后运行 `npm ci --ignore-scripts`、`npm run verify:plus`。有新版行为就增加相应回归用例。最后执行 `git switch main && git merge --ff-only sync/X.Y.Z`（替换真实版本）。不会自动推送或部署。

验证包括隐私扫描、类型检查、Plus 测试、社区共用功能测试、客户端构建。原版的只读聊天等断言与 Plus 不同，`npm test` 保留为原版全量对比，不等同于 Plus 发布门槛。若社区调整测试路径，更新 `scripts/plus/community.mjs`，不应忽略缺失测试。

## 发布与部署

- `npm run release`：验证后用 Git 提交和锁定依赖生成 `dist/better-paseo-plus-<标签>.zip`，创建本地带注释标签，不动运行目录。首次安装请依照 ZIP 内的安装说明。仓库中不存储生成物。
- `npm run deploy`：包含上述发布过程，备份并置换本机已启用的 Plus，单独重载它，再查运行状态。首次接管需将脚本给出的 SHA256 与已核对的安装目录比对后，加 `-- --adopt <SHA256>`；后续直接部署即可。运行目录有手改会拒绝覆盖，先将修改移到开发分支，备份并还原已发布目录后再部署。
- 社区版本在 `package.json` 和 `server/plus-base.json`。每个新发布的 main 提交分配 `X.Y.Z-plus.N`，相同提交复用标签；发行包中 `server/plus-release.json` 记录标签和提交。重发同一版本不会覆盖不同内容的 ZIP，也不会改动相同安装的回滚点。
- 本地通过后手动 `git push --atomic origin main refs/tags/X.Y.Z-plus.N`。只推明确的标签，不发布 ZIP 或本地配置。

## 回滚

`npm run rollback` 不需要重新构建，只恢复上一次切换前的完整目录并重载，Git 和用户设置不变。回滚也保留当时的目录，再运行一次会切回。脚本校验当前目录与备份的指纹，拒绝恢复损坏的备份或丢弃手改。

记录在 `~/.paseo/plus-backups/current.json`，每次切换的旧目录在 `switch-*/before`，对应指纹在 `record.json`。重载失败会自动换回旧目录并尝试重载。若关机等打断两次改名，先停止后续操作，核对最近的记录与 before；保留现场，先将现有异常目录另行备份，再把校验通过的 before 复制到原路径，执行 `paseo plugin reload better-paseo-plus`。不要覆盖未知改动。确认 current.json 与恢复版本相符后再继续。
