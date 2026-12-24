"""本地发布与回滚。只置换已安装的 Plus 目录，拒绝动社区版、设置、聊天和未保存的改动。"""
import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from package_plus import PLUGIN, ROOT, clean_main, read, release, require


def digest(folder):
    """目录指纹含相对路径和内容，拒绝软链接；与首次导入的校验记录一致。"""
    require(folder.is_dir() and not folder.is_symlink(), f"不是独立目录：{folder}")
    h = hashlib.sha256()
    for file in sorted(folder.rglob("*")):
        require(not file.is_symlink(), f"不接受软链接：{file}")
        if file.is_file():
            sha = hashlib.sha256(file.read_bytes()).hexdigest()
            h.update(f"{sha}  {file.relative_to(folder).as_posix()}\n".encode())
    return h.hexdigest()


def status(home, target, *, recovering=False):
    data = subprocess.check_output(["paseo", "plugin", "ls", PLUGIN, "--home", str(home), "--json"], text=True)
    plugins = json.loads(data)
    plugin = plugins[0] if isinstance(plugins, list) and len(plugins) == 1 else {}
    require(plugin.get("id") == PLUGIN and plugin["path"] == str(target)
            and plugin["installation"]["identity"] == {"kind": "directory", "path": str(target)}
            and plugin["enabled"],
            "当前 Plus 不是预期路径的已启用本地插件，已停止。")
    # 回滚前允许已加载失败的安装，重载后的校验仍必须是 running。
    require((recovering and plugin["status"] in ("failed", "error"))
            or (plugin["status"] == "running" and not plugin.get("error")), "Plus 未正常运行。")


def reload_plugin(home, target):
    subprocess.run(["paseo", "plugin", "reload", PLUGIN, "--home", str(home)], check=True)
    status(home, target)


def save(path, obj):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(obj, indent=2) + "\n", encoding="utf-8")
    tmp.replace(path)


def validate_install(folder):
    require(read(folder / "paseo-plugin.json")["id"] == PLUGIN, "目录不是 Better Paseo Plus。")


def validate_current(target, state, adoption=None):
    validate_install(target)
    current = digest(target)
    if state.exists():
        require(not adoption, "已接管该目录，无需 --adopt。")
        require(read(state)["live"] == current, "运行目录已被修改，先把改动移回开发仓库；不会覆盖。")
    else:
        require(current == adoption, "首次接管须先核对源码并显式传 --adopt " + current)
    return current


def rollback_source(state, folder):
    """备份按次保留。只接受当前状态指向且内容未变化的备份。"""
    previous = read(state)
    relative = Path(previous["backup"])
    require(len(relative.parts) == 1 and relative.name.startswith("switch-"), "备份路径非法。")
    backup = state.parent / relative / "before"
    require(backup.resolve().parent.parent == state.parent.resolve()
            and digest(backup) == previous["before"], "备份损坏，停止回滚。")
    shutil.copytree(backup, folder)
    require(digest(folder) == previous["before"], "回滚副本校验失败。")


def activate(target, folder, state, expected, reload):
    """切换窗口仅涉及同一文件系统内的目录改名。重载或状态校验失败时自动还原并重新加载旧版本。"""
    validate_install(folder)
    new = digest(folder)
    require(digest(target) == expected, "打包期间运行目录已变化，已停止。")
    if new == expected:
        print("已部署相同版本，保留现有回滚点。")
        return
    backup = Path(tempfile.mkdtemp(prefix="switch-", dir=state.parent))
    old = backup / "before"
    record = {"backup": backup.name, "before": expected, "live": new}
    save(backup / "record.json", record)
    print(f"切换记录：{backup}\n{expected} -> {new}", flush=True)
    target.rename(old)
    try:
        folder.rename(target)
        require(digest(old) == expected, "切换期间检测到未保存的变化。")
        reload()
        require(digest(target) == new, "重载后插件文件与发行包不一致。")
        save(state, record)
    except BaseException:
        if target.exists():
            target.rename(backup / "failed")
        old.rename(target)
        print("切换失败，已还原原目录，重新加载旧版本。", file=sys.stderr)
        reload()
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["release", "deploy", "rollback"])
    parser.add_argument("--adopt", help="首次部署：已核对的运行目录 SHA256")
    args = parser.parse_args()
    require(args.action == "deploy" or not args.adopt, "--adopt 只用于首次部署。")
    os.umask(0o077)
    if args.action == "release":
        with tempfile.TemporaryDirectory() as temp:
            release(Path(temp) / PLUGIN)
        return

    import fcntl  # 本地部署使用 macOS/Linux 的文件锁，进程退出后自动释放。
    home = Path(os.environ.get("PASEO_HOME") or Path.home() / ".paseo").expanduser().resolve()
    target = home / "local-plugins" / PLUGIN
    require(target.resolve() == target and target != ROOT, "拒绝替换开发仓库或软链接。")
    status(home, target, recovering=args.action == "rollback")
    backups = home / "plus-backups"
    backups.mkdir(exist_ok=True)
    require(backups.resolve() == backups, "备份目录不能是软链接。")
    state = backups / "current.json"
    with (backups / "lock").open("a") as lock, tempfile.TemporaryDirectory(dir=backups) as temp:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        folder = Path(temp) / PLUGIN
        current = validate_current(target, state, args.adopt)
        if args.action == "deploy":
            release(folder)
            require(read(folder / "server/plus-release.json")["commit"] == clean_main(), "部署前提交已变化。")
        else:
            rollback_source(state, folder)
        status(home, target, recovering=args.action == "rollback")
        activate(target, folder, state, current, lambda: reload_plugin(home, target))
        print(f"{PLUGIN}: running; sha256={digest(target)}")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError) as error:
        print("未完成：", error, file=sys.stderr)
        sys.exit(1)
