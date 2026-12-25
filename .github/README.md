# Better Paseo Plus

这个仓库保留 [Better Paseo](https://github.com/RoundRedDot/better-paseo) 的 Git 历史，同时维护自己的任务看板与 macOS 快速对话启动器，并使用独立插件 ID（`better-paseo-plus`）和数据目录。

Plus 新增的核心能力包括：

- **看板交互增强**：把已完成/未读对话拖回「待输入」待继续、侧栏直接续聊、单泳道展开、进看板自动折叠工作区侧栏、删除空对话。
- **看板快速对话弹窗**：双击 Option（`⌥⌥`）居中呼出，支持新建/续聊、建目录工作区或 Git Worktree、图片附件、`@` 文件与 `/` 命令技能补全及贴标签。
- **子代理归并**：将 Paseo 与 Provider 子代理（含多级孙任务）归并到顶层父卡片，按最高紧急度上浮泳道并自动展开异常或命中项。
- **原生工作区标签管理**：支持卡片快捷键 `M`、详情页与快速对话打标，内置 10 色盘、内联新建、全局改名改色及删除影响预检。
- **macOS 原生独立启动器**：跨应用全局双击 Option 呼出 Liquid Glass 面板，支持登录自启、按需拉起本机 Paseo 服务、桌面版关闭期原生任务通知与动态 Node 运行时解析。

相关文档：

- [Plus 功能与维护手册（含同步、部署、回滚与 macOS 启动器）](../docs/plus.md)
- [ZIP 安装说明](../安装说明.txt)
- [社区功能说明](../README-zh.md)（社区安装命令不适用于 Plus）

要更新社区代码，先执行 `npm run upstream:check`，再执行 `npm run upstream:sync`。合并只在独立分支上进行，**不会自动上线**。
