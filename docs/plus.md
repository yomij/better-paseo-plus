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

## macOS 快速对话（双击 Option）

在其他应用里快速按下、松开两次 ⌥，在鼠标所在屏幕弹出输入框。左、右 Option 均可；每次按住以及两次松开间隔均不超过 350 毫秒。组合键或长按不算，双击空格照常输入。Paseo 桌面端在前台时，由 Plus 看板自己处理；其他 Paseo 页面可从菜单栏点「新建 Paseo 对话」。在网页看板上，页面失焦会取消待触发的入口。

- 标题栏选工作区和新对话，也可在该工作区内选择最近的对话。回车发送、Shift + 回车换行；支持粘贴或拖入图片、@ 文件及 / 命令。已有对话沿用原设置，进行中的任务使用补充指令（steer），不主动中断。
- Esc 先收起候选项，再隐藏窗口；切走或再次双击 Option 也能隐藏。草稿只在内存中暂存，发送成功清空，退出前请处理未发内容。目标失效时先手动重选，以免误发。
- 菜单栏可暂停快捷键或退出。若跨应用无响应，可从菜单打开「系统设置 → 隐私与安全性 → 辅助功能」，自行决定是否允许 Better Paseo Launcher，重新启动它后再试。若已把听写等设为同一手势，需自行在系统设置中调整。不开启权限仍可点菜单使用。
- Launcher 仅订阅修饰键变化，以系统事件计数排除组合输入；不读取其他应用的打字内容。只加载包内页面，不开网络端口，经本机 Paseo 桌面版的 Unix socket 工作。工作区、最近对话和补全只在本机读取，发送才会交给所选的 Paseo 服务商。

### 登录与按需启动

- 在菜单栏勾选「登录时自动启动」，以后登录 macOS 时只启动 Launcher，不弹出面板、不启动 Paseo。可随时取消；若系统要求确认，点击该菜单项前往「登录项」允许。设置以 macOS 为准。
- 双击 Option 或点击「新建 Paseo 对话」后，优先复用本机服务。只有它明确处于停止状态时，才调用桌面版自带的 `paseo daemon start`，按现有配置在后台启动服务，不打开桌面窗口。启动中可以先打字；失败后草稿仍在，点「重试」重新连接。只重试读取，不重发消息。
- 需要查看完整执行进度时，可点悬浮窗右下角「Paseo」或菜单栏「打开 Paseo」直接拉起桌面版。
- 开启菜单栏「后台任务通知」后，在 Paseo 桌面版关闭期间，任务完成、等待审批或出错会弹出 macOS 原生系统通知，点击直达对应任务；Paseo 桌面版已在运行时由桌面版自己提醒，不重复弹窗。
- 单独启动的后台服务不会随 Launcher 或桌面窗口关闭而退出。若要停止，先确认没有进行中的任务，再运行 `paseo daemon stop`。只读检查 `--smoke` 不会自动启动服务。

### 构建和卸载

macOS 13+，Xcode Command Line Tools、Node 26、已安装至 /Applications 的 Paseo 桌面版。先按上文安装项目依赖；测试另需 Google Chrome（离线模拟面板操作，不发送真实消息）。

```sh
npm run test:launcher   # 包含 launcher:build、Swift 手势和 JS 测试
"dist/Better Paseo Launcher.app/Contents/MacOS/Launcher" --smoke  # 本机只读：检查弹窗、焦点、工作区和模型
npm run launcher:install
open "$HOME/Applications/Better Paseo Launcher.app"
# 可选：也可用已安装的程序设置登录项。只查询时用 --login-status，关闭用 --disable-login。
"$HOME/Applications/Better Paseo Launcher.app/Contents/MacOS/Launcher" --enable-login
```

只需构建可用 `npm run launcher:build`。安装不会修改登录项或系统权限。独立 App 不再记录编译机上的 Node 路径，运行时优先复用本机 Paseo.app 自带的 Node 运行时，并自动回退到标准本机 Node 安装位置；更新 Launcher 时，应先退出并移走旧 App，再重新构建安装。卸载前先取消「登录时自动启动」，从菜单栏退出后将该 App 移到废纸篓，按需在系统设置中撤销权限；看板内的快捷键由插件版本决定。
