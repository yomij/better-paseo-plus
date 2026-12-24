// 兼容 Plus 设置页现有的宿主命令。只在开发仓库合并，不让升级按钮直接替换运行目录。
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { existsSync, readFileSync } from "node:fs";

const repo = resolve(process.env.BETTER_PASEO_PLUS_REPO || join(homedir(), "Documents/GitHub/better-paseo-plus"));
const [action, hash] = process.argv.slice(2);
const sync = action === "upgrade" && process.argv.length === 4 && /^[0-9a-f]{40}$/.test(hash);
if (!sync && !(action === "rollback" && process.argv.length === 3)) {
  console.error("用法：plus-maintenance.mjs upgrade <社区提交> | rollback");
  process.exit(2);
}
if (!existsSync(join(repo, ".git")) || JSON.parse(readFileSync(join(repo, "paseo-plugin.json"), "utf8")).id !== "better-paseo-plus") {
  console.error("未找到 Plus 开发仓库。分享包请按安装说明手动更新；开发者可设置 BETTER_PASEO_PLUS_REPO。");
  process.exit(1);
}
const result = spawnSync("npm", sync ? ["run", "upstream:sync", "--", "--expect", hash] : ["run", "rollback"],
  { cwd: repo, stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
