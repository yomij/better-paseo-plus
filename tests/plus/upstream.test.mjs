import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// 使用两个独立的临时本地仓库，不触碰真实 main、远程网络或已安装的插件。
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "plus-sync-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const upstream = join(dir, "community");
  const plus = join(dir, "plus");
  mkdirSync(upstream);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file",
    GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.invalid" };
  // 允许在 Git hook 环境中运行测试，不继承调用方仓库的索引。
  for (const key of ["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]) delete env[key];
  const git = cwd => (...args) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: "pipe" }).trim();
  const src = git(upstream);
  const dst = git(plus);
  const write = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
  const pkg = { name: "better-paseo", version: "1.10.1", build: 202612232245, scripts: { test: "node test.mjs" } };
  src("init", "-b", "main");
  write(join(upstream, "package.json"), pkg);
  write(join(upstream, "paseo-plugin.json"), { id: "better-paseo" });
  write(join(upstream, "board.json"), "community");
  src("add", ".");
  src("commit", "-m", "release 1.10.1");
  src("tag", "1.10.1");
  const base = { hash: src("rev-parse", "HEAD"), version: pkg.version, build: pkg.build };
  src("clone", "--origin", "upstream", upstream, plus);
  mkdirSync(join(plus, "server"));
  mkdirSync(join(plus, "scripts/plus"), { recursive: true });
  const script = join(plus, "scripts/plus/upstream.mjs");
  copyFileSync(new URL("../../scripts/plus/upstream.mjs", import.meta.url), script);
  const scripts = Object.fromEntries(["upstream:check", "upstream:sync", "verify:plus", "deploy", "rollback", "release"].map(k => [k, "node " + k]));
  write(join(plus, "package.json"), { ...pkg, scripts: { ...pkg.scripts, ...scripts } });
  write(join(plus, "server/plus-base.json"), base);
  write(join(plus, "paseo-plugin.json"), { id: "better-paseo-plus" });
  write(join(plus, "board.json"), "DIY");
  dst("add", ".");
  dst("commit", "-m", "feat: customize board");
  const main = dst("rev-parse", "HEAD");
  function release({ conflict = false, version = "1.11.0", build = 202612240000 } = {}) {
    if (conflict) write(join(upstream, "board.json"), "changed");
    write(join(upstream, "package.json"), { ...pkg, version, build });
    src("commit", "-am", "release " + version);
    src("tag", "-a", version, "-m", version);
    return src("rev-parse", "HEAD");
  }
  function run(code, ...args) {
    const result = spawnSync(process.execPath, [script, ...args], { cwd: dir, env, encoding: "utf8" });
    const output = result.stdout + result.stderr;
    assert.equal(result.status, code, output);
    assert.equal(dst("rev-parse", "main"), main);
    return output;
  }
  return { src, dst, plus, upstream, base, main, release, run };
}

test("只认社区数字标签；同名本地标签、Plus tag 和未发布 HEAD 均不影响 check/sync", t => {
  const { src, dst, plus, upstream, run, main } = fixture(t);
  writeFileSync(join(upstream, "draft"), "not released");
  src("add", "draft");
  src("commit", "-m", "draft");
  for (const tag of ["media-assets", "1.11.0-plus.1", "1.11.0-rc.1"]) src("tag", tag);
  dst("tag", "-f", "1.10.1", "HEAD");
  dst("tag", "9.0.0");
  dst("config", "fetch.pruneTags", "true");
  assert.match(run(0, "check"), /已是最新稳定版/);
  assert.match(run(0, "sync"), /已是最新稳定版/);
  assert.equal(dst("rev-parse", "1.10.1"), main);
  assert.equal(dst("rev-parse", "9.0.0"), main);
  assert.equal(dst("branch", "--show-current"), "main");
  assert.equal(dst("status", "--porcelain"), "");
  assert.equal(JSON.parse(readFileSync(join(plus, "board.json"))), "DIY");
});

test("检查不切分支；只在干净 main 合并预期哈希，保留 DIY、脚本与双亲历史", t => {
  const { dst, plus, main, release, run } = fixture(t);
  const hash = release();
  assert.match(run(0, "check"), /有更新/);
  assert.match(run(1, "sync", "--expect", main), /不一致/);
  assert.equal(dst("branch", "--show-current"), "main");
  writeFileSync(join(plus, "unsaved"), "DIY");
  assert.match(run(1, "sync"), /干净/);
  rmSync(join(plus, "unsaved"));
  dst("switch", "-c", "feat/mine");
  assert.match(run(1, "sync"), /main/);
  dst("switch", "main");
  assert.match(run(0, "sync", "--expect", hash), /verify:plus/);
  assert.equal(dst("branch", "--show-current"), "sync/1.11.0");
  assert.equal(dst("rev-parse", "HEAD^1"), main);
  assert.equal(dst("rev-parse", "HEAD^2"), hash);
  assert.deepEqual(JSON.parse(dst("show", "HEAD:server/plus-base.json")), { hash, version: "1.11.0", build: 202612240000 });
  assert.equal(JSON.parse(dst("show", "HEAD:package.json")).scripts.deploy, "node deploy");
  assert.equal(JSON.parse(dst("show", "HEAD:board.json")), "DIY");
  assert.equal(dst("status", "--porcelain"), "");
  assert.match(run(0, "check"), /已是最新稳定版/);
});

test("冲突中断并锁定旧基准；解决后可继续，拒绝误删 Plus 命令", t => {
  const { dst, plus, base, release, run } = fixture(t);
  const hash = release({ conflict: true });
  assert.match(run(1, "sync"), /git merge --abort/);
  assert.equal(dst("rev-parse", "MERGE_HEAD"), hash);
  assert.deepEqual(JSON.parse(dst("show", ":server/plus-base.json")), base);
  assert.match(run(1, "sync", "--continue"), /冲突/);
  writeFileSync(join(plus, "board.json"), '"both"\n');
  const manifest = join(plus, "package.json");
  const pkg = readFileSync(manifest);
  writeFileSync(manifest, dst("show", "MERGE_HEAD:package.json"));
  dst("add", "board.json", "package.json");
  assert.match(run(1, "continue"), /恢复 Plus/);
  writeFileSync(manifest, pkg);
  dst("add", "package.json");
  run(0, "sync", "--continue");
  assert.equal(JSON.parse(dst("show", "HEAD:server/plus-base.json")).hash, hash);
  assert.equal(JSON.parse(dst("show", "HEAD:board.json")), "both");
});

test("标签版本、build 不匹配或基准不是祖先时拒绝同步", t => {
  const { src, dst, release, run } = fixture(t);
  release({ build: 202612222345 });
  assert.match(run(1, "sync"), /build/);
  src("tag", "1.12.0");
  assert.match(run(1, "sync"), /package.json/);
  src("tag", "-d", "1.12.0");
  src("checkout", "--orphan", "unrelated");
  src("commit", "-m", "unrelated");
  release({ version: "1.13.0" });
  assert.match(run(1, "sync"), /历史/);
  assert.equal(dst("branch", "--show-current"), "main");
});
