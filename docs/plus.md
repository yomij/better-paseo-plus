# Better Paseo Plus 功能与维护手册

Better Paseo Plus 基于社区版 [Better Paseo](https://github.com/RoundRedDot/better-paseo)（当前社区基准见 `server/plus-base.json`）演进，使用独立插件 ID（`better-paseo-plus`）与独立数据目录（`~/.paseo/plugin-data/better-paseo-plus`）。

开发在 Git 仓库，运行在 `~/.paseo/local-plugins/better-paseo-plus`。切换开发分支不会改正在运行的插件。原版是独立安装，保持停用即可，不要用市场命令更新本地 Plus。

## Plus 新增特性总览

| 模块 | 核心能力 | 主要入口 / 快捷键 | 适用范围 |
| --- | --- | --- | --- |
| 看板交互增强 | 跨泳道拖拽待继续、侧栏直接续聊、单泳道展开、自动收纳工作区侧栏、删除空对话 | 拖拽卡片、工具栏「单泳道展开」、卡片菜单「删除空对话」 | 桌面 / Web 看板 |
| 看板快速对话 | 居中浮动输入框，支持新建/续聊、新建工作区或 Worktree、发图、`@` 文件与 `/` 命令补全、贴标签 | 看板「新建对话」或双击 Option（`⌥⌥`） | 桌面 / Web 看板 |
| 子代理归并 | Paseo 与 Provider 子代理（含多级孙任务）归并到顶层父卡片，按最高紧急度上浮泳道并自动展开异常项 | 默认开启；看板/设置可切回「平级显示子代理」 | 任务看板（按设备保存） |
| 原生工作区标签 | 直接读写 Paseo daemon 原生 10 色标签，支持搜索、内联创建、全局改名改色及删除影响预检 | 卡片右键「编辑标签」（`M`）、详情 `+ 标签`、快速对话标签胶囊 | 本机工作区 |
| macOS 独立启动器 | 跨应用全局双击 Option 呼出原生液态玻璃面板，支持登录自启、按需启动服务和后台任务通知 | 全局双击 Option（`⌥⌥`）或菜单栏图标 | macOS 13+ |
| Plus 工程化维护 | 独立插件隔离、基于社区基准的版本检查、隔离分支同步上游、测试打包、指纹护航部署与一键回滚 | `npm run upstream:*` / `verify:plus` / `release` / `deploy` / `rollback` | 本机开发与维护 |

### 看板交互增强

- **跨泳道拖拽流转（拖回「待输入」待继续）**：在桌面/Web 看板上可直接拖动本机卡片切换状态，不主动发送消息：
  - 将「已完成」或「待查看（未读）」的本机对话拖到「待输入」，标为「待继续」留待跟进；失败任务需先显式处理，不允许用跟进标记遮盖错误。
  - 将「待继续」卡片拖回「已完成」可取消跟进；也可将卡片拖至「待查看」标为未读、拖至「已归档」归档（开启归档列时），或把已归档的本机对话拖回「已完成 / 待查看 / 待输入」恢复。
  - 仅接受看板内卡片拖拽，并在松手时重新校验最新状态，避免拖动期间卡片状态变化导致误操作。
- **侧栏直接继续聊天**：卡片详情中的对话面板保留 Paseo 原生输入框与草稿管理，选中任务后可直接在看板右侧边栏继续发消息，无需跳转离开看板。
- **单泳道展开与宿主侧栏自动收纳**：
  - 桌面/Web 看板工具栏支持切换「单泳道展开 / 恢复多泳道布局」，把更多横向空间留给右侧详情与聊天区，按主机记住状态且不覆盖多列模式的手动折叠记录。
  - 宽屏桌面/Web 点击侧边栏进入看板时自动折叠 Paseo 左侧工作区侧栏，离开看板时自动恢复。
- **删除空对话**：对本机空置且处于空闲状态的对话，卡片菜单提供「删除空对话」，永久删除前弹出确认并再次校验内容与状态未变，仅删会话、保留工作区及文件。
- **独立身份与 Plus 更新指引**：设置页「版本」标签按 `server/plus-base.json` 对比官方最新稳定版，展示本机升级与回滚命令，不与原版市场安装混淆。

### 看板快速对话弹窗（Quick Composer）

在看板点击「新建对话」，或焦点不在输入框/控件/菜单时**双击 Option（`⌥⌥`，350 毫秒窗口）**，在看板中央弹出浮动输入卡片（在 macOS 浏览器中打开看板时会短暂延迟，若系统原生 Launcher 已接管焦点则自动取消，避免同时弹出两份面板）：

- **新建与续聊合一**：底部托盘栏选择项目、切换已有工作区、新建目录工作区或 Git Worktree，也可直接选择已有对话续聊。内联胶囊切换 Provider、模型、思考等级与模式并自动记住上次偏好（兼容 Paseo 0.22.4 Provider 就绪状态检测）。
- **发送与快捷键**：回车直接创建并发送首条消息（或续聊发送追问），也支持留空直接建新对话/在侧栏打开已有对话；`Shift + Enter` 换行。
- **图片附件**：支持点击 `+` 选图、剪贴板粘贴（`Cmd/Ctrl + V`）和拖拽上传，带缩略图预览；单条消息最多 6 张、单张不超过 10 MB，新建与续聊均支持。
- **`@` 文件引用与 `/` 命令技能补全**：
  - 服务端新增 `plus.composer.files`（校验授权工作区/项目根目录并基于 `git ls-files` 索引）和 `plus.composer.commands`（读取 daemon 命令列表与本地技能/命令，续聊时直接查询当前活跃 agent 的实时命令）。
  - 输入 `@` 或 `/` 弹出补全菜单（忽略邮箱和路径中间字符），支持 `↑`/`↓` 键盘导航并自动滚动跟随选中项、`Tab`/`Enter` 插入、`Esc` 收起。
- **弹层锚定与自动收起**：项目、工作区、标签、模型、思考等级、模式和续聊等下拉弹层均锚定在对应按钮正下方并自动避让视口边界；点击弹层外区域、焦点移出或窗口失焦时自动收起当前弹层（点背景遮罩先收起弹层而非直接关闭整个输入框）。

### 子代理归并到顶层父卡片

将原本分散在各泳道的子代理收拢到所属主任务下，减少看板噪音且不漏掉关键异常：

- **统一归并范围**：同时归并 Paseo 子代理和 Provider 内置子代理（Claude Code、Codex、Oh My Pi、Pi 等），支持多级孙任务逐层归并到当前看板上的最顶层有效父卡片，并内置循环引用防护。
- **归档隔离与孤儿保护**：活跃子代理不会归入已归档父卡片，已归档子代理不会污染活跃父卡片（双方同为已归档时可归并，含历史断开记录）；父卡片不在当前时间窗口（如超出 24h / 7d）的子代理保留为独立卡片，避免任务凭空消失。
- **泳道按最高紧急度上浮**：非归档父卡片的泳道由「自身 + 全部归并子孙」中最紧急状态决定，优先级依次为：**真实待输入（审批/提问） > 失败（待查看） > 运行中 > 手动待继续/新空对话 > 待查看未读 > 已完成**。侧边栏待回答问题计数同步统计被归并的子代理。
- **异常与命中项自动展开**：父卡片折叠完整子任务列表时，会自动露出待输入、失败及命中搜索/筛选的子代理（按树形缩进对齐），支持在父卡片内直接处理权限审批/查看计划、预览报错摘要、快捷标为已读或定位跳转。
- **搜索与筛选保父显子**：只要子树内任一子孙命中搜索词或筛选条件，父卡片即保留在看板上并自动展开命中子项。
- **按设备切换**：每台设备默认开启归并模式，可随时在看板工具栏或设置页打开「平级显示子代理」切回平铺视图。

### 原生工作区标签打标与管理

直接对接 Paseo daemon 原生工作区标签体系，无需离开看板即可给任务所属工作区打标和维护标签库：

- **多入口打标**：
  - 卡片右键菜单点击「编辑标签」或按快捷键 `M`；
  - 卡片详情页点击 `+ 标签`；
  - 看板快速对话底部标签选择器：复用已有工作区时按差异增量同步标签，新建工作区或 Git Worktree 时创建完成后自动贴上所选标签。
- **搜索、内联新建与 10 色盘**：`WorkspaceLabelDialog` 支持按名称搜索已有标签，输入新名称时可直接选择 Paseo 原生 10 种颜色（紫罗兰、天蓝、翠绿、橙色、粉色、靛蓝、青绿、红色、琥珀、蓝色）内联创建并立即贴标。
- **全局管理与删除保护**：支持全局重命名和修改标签颜色（同步生效到所有使用该标签的工作区）；删除标签前先预检并展示受影响的工作区数量，二次确认后再从 daemon 标签库及对应工作区移除。
- **实时同步**：通过 `plus.workspace-labels.set / update / inspect-delete / delete` 四个 Plus RPC 操作本机 daemon，操作结果实时同步到看板状态。

## macOS 快速对话（双击 Option）

独立菜单栏应用 `Better Paseo Launcher.app` 把快速对话带到整个 macOS。在其他应用里快速按下、松开两次 ⌥，在鼠标所在屏幕弹出非激活浮动输入框（不抢占原应用主窗口，也不拉起整个 Paseo）。左、右 Option 均可；每次按住以及两次松开间隔均不超过 350 毫秒。组合键或长按不算，双击空格照常输入。Paseo 桌面端在前台时，由 Plus 看板自己处理；其他 Paseo 页面可从菜单栏点「新建 Paseo 对话」。在网页看板上，页面失焦会取消待触发的入口。

- **界面与材质**：macOS 26+ 使用 Apple 原生 Liquid Glass 液态玻璃（`NSGlassEffectView` `.clear` 搭配通透托底），macOS 13–25 自动回退到原生 `NSVisualEffectView` 磨砂材质；应用自带极简暗钛金「Option-spark」圆角矩形图标（构建时按 Apple HIG squircle 裁切生成 `AppIcon.icns`）。
- **写作优先与静默加载**：输入框置顶，紧凑胶囊切换 Provider / 模型 / 思考等级 / 模式，底部凹槽托盘选择工作区、最近对话和「打开 Paseo」。初始化、切换服务商和发送中不再弹出加载横幅，改为禁用对应控件保持布局稳定，提示横幅仅用于展示错误信息。
- **发送、补全与续聊**：回车发送、`Shift + 回车` 换行；支持粘贴、拖入或按钮选择图片，以及 `@` 文件引用与 `/` 命令补全。已有对话沿用原设置，进行中的任务使用补充指令（steer），不主动中断。
- **快捷键与隐私边界**：`Esc` 先收起候选项，再隐藏窗口；切走或再次双击 Option 也能隐藏。草稿只在内存中暂存，发送成功清空，退出前请处理未发内容。目标失效时先手动重选，以免误发。
- **权限与本地通信**：菜单栏可暂停快捷键或退出。若跨应用无响应，可从菜单打开「系统设置 → 隐私与安全性 → 辅助功能」，自行决定是否允许 Better Paseo Launcher，重新启动它后再试。若已把听写等设为同一手势，需自行在系统设置中调整。不开启权限仍可点菜单使用。Launcher 仅订阅修饰键变化，以系统事件计数排除组合输入，不读取其他应用的打字内容；只加载包内页面，不开网络端口，经本机 Paseo 桌面版的 Unix socket 工作。工作区、最近对话和补全只在本机读取，发送才会交给所选的 Paseo 服务商。

### 登录、按需启动与后台任务通知

- **登录时自动启动**：基于 macOS `SMAppService`，在菜单栏勾选「登录时自动启动」后，登录 macOS 时只启动 Launcher，不弹出面板、不启动 Paseo。可随时取消；若系统要求确认，点击该菜单项前往「登录项」允许。设置以 macOS 为准。
- **按需拉起本机服务**：双击 Option 或点击「新建 Paseo 对话」后，优先复用本机服务。只有它明确处于停止状态时，才调用桌面版自带的 `paseo daemon start`，按现有配置在后台启动服务，不打开桌面窗口。启动中可以先打字；失败后草稿仍在，点「重试」重新连接。只重试读取，不重发消息。
- **直达 Paseo 桌面版**：需要查看完整执行进度时，可点悬浮窗右下角「Paseo」或菜单栏「打开 Paseo」直接拉起桌面版。
- **后台任务原生通知**：菜单栏「后台任务通知」（默认开启）通过被动订阅监听本机守护进程的任务完成、等待审批和执行出错事件（兼容无项目工作区，不干扰 Paseo 在线推送规划），且监听本身不会自动启动 Paseo。Paseo 桌面版关闭期间弹出 macOS 原生系统通知，点击经 `paseo://h/<serverId>/agent/<agentId>` 深链直达对应任务且不会误重开快速输入面板；Paseo 桌面版已在运行时由桌面版自己提醒，不重复弹窗。
- **后台服务退出说明**：单独启动的后台服务不会随 Launcher 或桌面窗口关闭而退出。若要停止，先确认没有进行中的任务，再运行 `paseo daemon stop`。只读检查 `--smoke` 不会自动启动服务。

### 构建和卸载

macOS 13+，Xcode Command Line Tools、Node 26、已安装至 `/Applications` 或 `~/Applications` 的 Paseo 桌面版。先按「新电脑准备」安装项目依赖；测试另需 Google Chrome（离线模拟面板操作，不发送真实消息）。

```sh
npm run test:launcher   # 包含 launcher:build、Swift 手势/运行时和 JS 测试
"dist/Better Paseo Launcher.app/Contents/MacOS/Launcher" --smoke  # 本机只读：检查弹窗、焦点、工作区和模型
npm run launcher:install
open "$HOME/Applications/Better Paseo Launcher.app"
# 可选：也可用已安装的程序设置登录项。只查询时用 --login-status，关闭用 --disable-login。
"$HOME/Applications/Better Paseo Launcher.app/Contents/MacOS/Launcher" --enable-login
```

只需构建可用 `npm run launcher:build`。安装不会修改登录项或系统权限。独立 App 不再记录编译机上的 Node 路径，运行时优先复用本机 `Paseo.app` 自带的 Electron Node 运行时（`ELECTRON_RUN_AS_NODE=1`），并自动回退到 Homebrew、`/usr/local`、Volta、fnm、asdf、nvm 等标准本机 Node 安装位置；更新 Launcher 时，应先退出并移走旧 App，再重新构建安装。卸载前先取消「登录时自动启动」，从菜单栏退出后将该 App 移到废纸篓，按需在系统设置中撤销权限；看板内的快捷键由插件版本决定。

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
