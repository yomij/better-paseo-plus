import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

// 不在调用者当前目录执行，避免从设置页打开终端时意外操作另一个仓库。
const root = resolve(import.meta.dirname, "../..");
const baseFile = "server/plus-base.json";
const tagPrefix = "refs/plus-upstream/tags/";
const stable = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const sha = /^[0-9a-f]{40}$/;
const commands = ["upstream:check", "upstream:sync", "verify:plus", "deploy", "rollback", "release"];

function requireThat(ok, message) {
  if (!ok) throw new Error(message);
}

function invoke(...args) {
  const p = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (p.error) throw p.error;
  return p;
}

function git(...args) {
  const p = invoke(...args);
  requireThat(p.status === 0, [p.stdout, p.stderr].join("\n").trim() || "git " + args.join(" ") + " 失败");
  return p.stdout.trim();
}

function isAncestor(older, newer) {
  const p = invoke("merge-base", "--is-ancestor", older, newer);
  requireThat(p.status === 0 || p.status === 1, p.stderr.trim() || "无法校验提交历史。");
  return p.status === 0;
}

const jsonAt = (ref, path) => JSON.parse(git("show", ref + ":" + path));
const gitState = file => existsSync(resolve(root, git("rev-parse", "--git-path", file)));

function checkPackage(pkg, release) {
  requireThat(pkg.name === "better-paseo" && pkg.version === release.version &&
    Number.isSafeInteger(pkg.build) && /^\d{12}$/.test(String(pkg.build)) && pkg.build === release.build,
    "package.json 的版本或 build 与社区基准不一致：" + release.version);
}

// 只信任 upstream 本次获取的数字标签，不合并尚未发布的主分支。
// 显式指定目标命名空间，避免本地同名标签、Plus 标签或远端删标互相影响。
function fetchStable() {
  git("fetch", "--atomic", "--no-tags", "--prune", "--no-prune-tags", "--no-recurse-submodules",
    "--no-write-fetch-head", "--refmap=", "upstream", "+refs/tags/*:" + tagPrefix + "*");
  const latest = git("for-each-ref", "--sort=-version:refname", "--format=%(refname:strip=3)", tagPrefix)
    .split("\n").find(tag => stable.test(tag));
  requireThat(latest, "upstream 没有 X.Y.Z 格式的稳定标签，已停止。");
  return latest;
}

function releaseAt(version) {
  requireThat(stable.test(version), "非法社区版本：" + version);
  const hash = git("rev-parse", "--verify", tagPrefix + version + "^{commit}");
  const pkg = jsonAt(hash, "package.json");
  const release = { hash, version, build: pkg.build };
  checkPackage(pkg, release);
  return release;
}

function validate(version, expected) {
  const base = jsonAt("HEAD", baseFile);
  const pinned = releaseAt(base.version);
  requireThat(base.hash === pinned.hash && base.build === pinned.build, "当前基准标签已变动，请人工核对，不自动追随重打标签。");
  checkPackage(jsonAt("HEAD", "package.json"), base);
  const next = releaseAt(version);
  requireThat(!expected || next.hash === expected, "市场请求与社区最新稳定标签不一致，请刷新版本后重试。");
  for (const target of ["HEAD", next.hash]) {
    requireThat(isAncestor(base.hash, target), "当前基准不在本地或目标版本的历史中，已停止。");
  }
  console.log("当前基准 " + base.version + "；社区稳定版 " + next.version + " (" + next.hash + ")");
  if (base.hash !== next.hash) {
    requireThat(next.build > base.build, "目标 build 未递增，已停止。");
    return next;
  }
}

function finish(next) {
  requireThat(gitState("MERGE_HEAD") && git("rev-parse", "MERGE_HEAD") === next.hash,
    "本次合并目标不符或合并已结束，请用 git status 检查。");
  requireThat(!git("ls-files", "-u") && !git("diff", "--name-only"),
    "仍有冲突或未暂存的修改。请解决冲突，确认后逐个 git add。");
  // 检查暂存区而非工作区，防止解决 package.json 冲突时误用整份原版文件。
  const pkg = jsonAt("", "package.json");
  checkPackage(pkg, next);
  const oldScripts = jsonAt("HEAD", "package.json").scripts;
  for (const name of commands) {
    requireThat(oldScripts?.[name] && oldScripts[name] === pkg.scripts?.[name], "请恢复 Plus 的 npm 命令：" + name);
  }
  requireThat(jsonAt("", "paseo-plugin.json").id === "better-paseo-plus", "请保留 Plus 插件 ID。");
  const file = resolve(root, baseFile);
  requireThat(lstatSync(file).isFile() && lstatSync(resolve(root, "server")).isDirectory(),
    "基准记录必须是仓库内的普通文件。");
  writeFileSync(file, JSON.stringify(next, null, 2) + "\n");
  git("add", "--", baseFile);
  git("commit", "-m", "chore(sync): merge Better Paseo " + next.version + " into Plus");
  console.log("已提交到 sync/" + next.version + "。未修改 main、推送或部署。");
  console.log("先用 git diff main...HEAD 审查代码与脚本，再执行 npm ci --ignore-scripts 和 npm run verify:plus。");
  console.log("确认通过后：git switch main && git merge --ff-only sync/" + next.version);
}

function run(args) {
  const [mode, option, hash] = args;
  const resume = (mode === "sync" && option === "--continue" && args.length === 2) ||
    (mode === "continue" && args.length === 1);
  requireThat(resume || (mode === "check" && args.length === 1) || (mode === "sync" &&
    (args.length === 1 || (option === "--expect" && args.length === 3 && sha.test(hash)))),
    "用法：upstream.mjs check | sync [--expect <40位哈希> | --continue]");
  requireThat(git("rev-parse", "--show-toplevel") === root, "请从独立 Plus 仓库运行。");
  const branch = git("branch", "--show-current");
  if (resume) {
    // 不再次 fetch；冲突处理期间社区发布新版也不能悄悄改变本次合并的目标。
    requireThat(branch.startsWith("sync/") && gitState("MERGE_HEAD"), "当前不是等待解决冲突的 sync 分支。");
    const next = validate(branch.slice(5));
    requireThat(next, "当前版本不需要合并。");
    return finish(next);
  }
  if (mode === "sync") {
    requireThat(branch === "main" && !git("status", "--porcelain", "--untracked-files=all") &&
      !["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer"].some(gitState),
      "只能在干净、无进行中操作的 main 分支同步。请先 git status 检查并保存改动。");
  }
  const next = validate(fetchStable(), hash);
  if (!next) return console.log("已是最新稳定版。");
  console.log(git("diff", "--shortstat", jsonAt("HEAD", baseFile).hash, next.hash));
  if (mode === "check") return console.log("有更新。可在干净的 main 分支运行 npm run upstream:sync。");
  requireThat(!isAncestor(next.hash, "HEAD"),
    "目标提交已在本地历史中，但基准记录未更新；请人工核对。");
  git("switch", "-c", "sync/" + next.version);
  try {
    git("-c", "rerere.enabled=false", "merge", "--no-ff", "--no-commit", "--no-overwrite-ignore", next.hash);
    finish(next);
  } catch (error) {
    if (gitState("MERGE_HEAD")) {
      console.error("合并暂停，main 未改变。执行 git status，审核并解决冲突，逐个 git add 后执行 node scripts/plus/upstream.mjs continue。");
      console.error("如需放弃：git merge --abort && git switch main。临时分支保留，请确认后再删除。");
    } else {
      console.error("请用 git status 检查临时分支，main 未改变。");
    }
    throw error;
  }
}

try {
  run(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
