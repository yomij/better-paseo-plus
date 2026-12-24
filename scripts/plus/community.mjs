// 沿用社区的 Vitest 配置与隔离设置。原版「只读聊天」等断言与 Plus 的产品约定不同，
// 默认回归跑双方共享的行为；npm test 仍可独立运行完整原版套件作对比。
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const suites = [
  "assistant-transform", "host-footer-gap", "file-preview", "file-reveal-server", "favicon-google",
  "link-title", "markdown-file-panel", "markdown-link-favicon", "markdown-local-image", "markdown-mention",
  "markdown-redundant-link-target", "mention-avatar", "provider-family", "standard-fold",
  "tasks-title-generation-server", "translation-helper-legacy", "turn-footers", "tasks-question-dialog",
  "tasks-detail-columns", "image-text-file-panel", "html-file-panel",
];
const files = suites.map(name => {
  const file = ["ts", "tsx"].map(ext => "test/unit/" + name + ".test." + ext).find(path => existsSync(resolve(root, path)));
  if (!file) throw new Error("缺少社区测试，请核对新版路径：" + name);
  return file;
});
// macOS 默认 TMPDIR 过长会让飞书头像测试的临时 Unix socket 超出路径限制。
const env = process.platform === "darwin" ? { ...process.env, TMPDIR: "/tmp" } : process.env;
const child = spawnSync(process.execPath, ["scripts/test.mjs", "--maxWorkers=3", "--minWorkers=1", ...files],
  { cwd: root, env, stdio: "inherit" });
if (child.error) throw child.error;
process.exitCode = child.status ?? 1;
