# Better Paseo Plus

这个仓库保留 [Better Paseo](https://github.com/RoundRedDot/better-paseo) 的 Git 历史，同时维护自己的任务看板。Plus 支持把已完成对话拖回「待输入」、在侧栏继续聊天、新建对话和单泳道展开。它使用独立插件 ID 和数据目录。

- [Plus 开发、同步、部署和回滚](../docs/plus.md)
- [ZIP 安装说明](../安装说明.txt)
- [社区功能说明](../README-zh.md)（社区安装命令不适用于 Plus）

要更新社区代码，先执行 `npm run upstream:check`，再执行 `npm run upstream:sync`。合并只在独立分支上进行，**不会自动上线**。
