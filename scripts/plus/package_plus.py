"""只从 Git 提交和锁定的依赖构建 Plus，不读取运行目录或用户数据。"""
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import zipfile
from pathlib import Path, PurePosixPath

ROOT = Path(__file__).resolve().parents[2]
PLUGIN = "better-paseo-plus"


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))


def require(valid, message):
    if not valid:
        raise ValueError(message)


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT, text=True).strip()


def clean_main():
    require(git("branch", "--show-current") == "main" and not git("status", "--porcelain"),
            "请先提交变更并切回干净的 main，再发布。")
    for op in ("MERGE_HEAD", "CHERRY_PICK_HEAD", "rebase-merge", "rebase-apply", "REVERT_HEAD"):
        require(not (ROOT / git("rev-parse", "--git-path", op)).exists(), "请先完成当前 Git 操作。")
    return git("rev-parse", "HEAD")


def version_for(commit):
    """package.json 跟随社区；Plus 每个提交只分配一次标签，重跑不重复升号。"""
    base = read(ROOT / "server/plus-base.json")
    package = read(ROOT / "package.json")
    version, sha = base["version"], base["hash"]
    require(re.fullmatch(r"\d+\.\d+\.\d+", version) and re.fullmatch("[0-9a-f]{40}", sha),
            "请检查社区基准。")
    require(git("merge-base", sha, commit) == sha, "当前提交未包含社区基准。")
    upstream = json.loads(git("show", sha + ":package.json"))
    for field in ("version", "build"):
        require(base[field] == package[field] == upstream[field], f"社区基准 {field} 不一致。")
    prefix = version + "-plus."
    last = 0
    for tag in git("tag", "--list", prefix + "*").splitlines():
        n = tag[len(prefix):]
        if n.isdigit():
            if git("rev-parse", tag + "^{commit}") == commit:
                return tag, False
            last = max(int(n), last)
    return prefix + str(last + 1), True


def dependency_paths(lock, roots):
    """沿 lockfile 查找实际安装位置。Paseo 会解析 type-only 引用，
    因而 @getpaseo/client 虽是开发依赖，也必须带上它和 protocol、relay 等传递依赖。
    """
    packages = lock["packages"]
    todo = [(PurePosixPath("."), dep) for dep in roots]
    seen = set()
    while todo:
        parent, name = todo.pop()
        require(re.fullmatch(r"(?:@[\w.-]+/)?[\w-][\w.-]*", name), "不支持的依赖名 " + name)
        for folder in [parent, *parent.parents]:
            key = str(folder / "node_modules" / name)
            if key in packages:
                break
        else:
            raise ValueError("锁文件缺少运行依赖 " + name)
        if key not in seen:
            seen.add(key)
            todo.extend((PurePosixPath(key), child) for child in packages[key].get("dependencies", {}))
    return sorted(seen)


def stage(commit, tag, folder):
    """Git 提交是发布内容的唯一来源。临时 npm ci 不改开发目录、不运行依赖安装脚本。"""
    manifest = read(ROOT / "paseo-plugin.json")
    require(manifest["id"] == PLUGIN, "不能打包其他插件。")
    paths = [*manifest["gitFiles"], "paseo-plugin.json", "scripts/plus-maintenance.mjs", "安装说明.txt"]
    for path in paths:
        require(path and not path.startswith(("/", "-", ".")) and ".." not in Path(path).parts
                and not any(c in path for c in ":*?[]"), "不支持的发行路径 " + path)
    scratch = folder.parent
    source = scratch / "source.zip"
    subprocess.run(["git", "archive", "--format=zip", "-o", str(source), commit, "--", *paths],
                   cwd=ROOT, check=True)
    with zipfile.ZipFile(source) as archive:
        archive.extractall(folder)
    package = read(folder / "package.json")
    staging = scratch / "locked"
    staging.mkdir()
    for name in ["package.json", "package-lock.json"]:
        shutil.copyfile(folder / name, staging / name)
    subprocess.run(["npm", "ci", "--include=dev", "--prefer-offline", "--ignore-scripts",
                    "--no-fund", "--no-audit"], cwd=staging, check=True)
    roots = (set(package["dependencies"]) - {"esbuild"}) | {"@getpaseo/client"}
    lock = read(folder / "package-lock.json")
    for key in dependency_paths(lock, roots):
        src = staging / key
        require(read(src / "package.json")["version"] == lock["packages"][key]["version"],
                "运行依赖与锁文件不一致：" + key)
        # 嵌套依赖另按 lockfile 选择，避免把开发工具或本机 .bin 带进包。
        shutil.copytree(src, folder / key, ignore=shutil.ignore_patterns("node_modules"), symlinks=True)
    (folder / "server/plus-release.json").write_text(json.dumps({"tag": tag, "commit": commit}, indent=2) + "\n")
    for name in ("scripts/plus-maintenance.mjs", "index.client.tsx", "index.server.ts", "server/plus-base.json"):
        require((folder / name).is_file(), "发布包缺少 " + name)


def make_zip(folder, path):
    """固定文件顺序、时间和权限，避免在 ZIP 中泄露宿主路径或本地时间。"""
    with zipfile.ZipFile(path, "x", compression=zipfile.ZIP_DEFLATED) as out:
        for file in sorted(folder.rglob("*")):
            require(not file.is_symlink(), "发行包不允许符号链接。")
            if file.is_file():
                info = zipfile.ZipInfo(PLUGIN + "/" + file.relative_to(folder).as_posix())
                info.external_attr = (0o100755 if file.stat().st_mode & 0o111 else 0o100644) << 16
                out.writestr(info, file.read_bytes(), compress_type=zipfile.ZIP_DEFLATED)
    with zipfile.ZipFile(path) as check:
        require(check.testzip() is None, "ZIP 完整性校验失败。")
    return hashlib.sha256(path.read_bytes()).hexdigest()


def release(folder):
    commit = clean_main()
    tag, new = version_for(commit)
    subprocess.run(["npm", "run", "verify:plus"], cwd=ROOT, check=True)
    require(clean_main() == commit, "验证期间代码已变化。")
    stage(commit, tag, folder)
    dist = ROOT / "dist"
    dist.mkdir(exist_ok=True)
    output = dist / f"{PLUGIN}-{tag}.zip"
    with tempfile.TemporaryDirectory(dir=dist) as tmp:
        candidate = Path(tmp) / output.name
        sha = make_zip(folder, candidate)
        require(clean_main() == commit, "发布期间代码已变化。")
        if output.exists():
            require(output.read_bytes() == candidate.read_bytes(), "同名 ZIP 内容不同，拒绝覆盖。")
        else:
            os.link(candidate, output)
    if new:
        git("tag", "-a", tag, commit, "-m", "Better Paseo Plus " + tag)
    print(f"Plus {tag} @ {commit}\n{output}\nSHA256 {sha}", flush=True)
