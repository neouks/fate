"""Keep local configuration, runtime data, and build output outside source."""

import errno
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import time


def config_home(env, platform=None, home=None):
    platform = platform or sys.platform
    home = home or Path.home()
    override = env.get("FATE_HOME", "").strip()
    if override:
        return Path(override).expanduser().resolve()
    if platform == "win32":
        return Path(env.get("APPDATA") or home / "AppData" / "Roaming") / "Fate"
    if platform == "darwin":
        return home / "Library" / "Application Support" / "Fate"
    return Path(env.get("XDG_CONFIG_HOME") or home / ".config") / "fate"


def _link(source, target, directory):
    if sys.platform == "win32":
        if directory:
            subprocess.run(["cmd", "/c", "mklink", "/J", str(source), str(target)],
                           check=True, capture_output=True)
        return  # Windows file symlinks require Developer Mode or elevated privileges.
    source.symlink_to(target, target_is_directory=directory)


def _move(source, target):
    try:
        source.rename(target)
        return
    except OSError as error:
        if error.errno != errno.EXDEV:
            raise
    staging = target.with_name(f"{target.name}.migrating-{os.getpid()}")
    if staging.exists():
        raise FileExistsError(f"迁移临时路径已存在：{staging}")
    try:
        if source.is_dir():
            shutil.copytree(source, staging, symlinks=True)
        else:
            shutil.copy2(source, staging)
        staging.rename(target)
        if source.is_dir():
            shutil.rmtree(source)
        else:
            source.unlink()
    finally:
        if staging.is_dir():
            shutil.rmtree(staging)
        elif staging.exists():
            staging.unlink()


def _is_link(source):
    if source.is_symlink():
        return True
    if sys.platform != "win32":
        return False
    try:
        return bool(source.lstat().st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT)
    except FileNotFoundError:
        return False


def _migrate(source, target, directory):
    if source == target:
        return
    source.parent.mkdir(parents=True, exist_ok=True)
    target.parent.mkdir(parents=True, exist_ok=True)
    if source.exists() and source.resolve() == target.resolve():
        return
    if _is_link(source):
        previous = source.resolve()
        if not previous.exists() and not target.exists():
            raise FileNotFoundError(f"旧链接目标不存在，请恢复数据后重试：{source} -> {previous}")
        if not target.exists() and previous.exists():
            _move(previous, target)
        elif target.exists() and previous.exists() and previous != target.resolve():
            raise FileExistsError(f"迁移目标与旧链接均有内容，请先检查：{source} -> {target}")
        if sys.platform == "win32" and directory:
            source.rmdir()
        else:
            source.unlink()
    elif source.exists():
        if target.exists():
            raise FileExistsError(f"迁移目标已有内容，请先检查：{source} -> {target}")
        _move(source, target)
    elif not target.exists() and directory:
        target.mkdir(parents=True)
    if target.exists():
        _link(source, target, directory)


def _recover_generated_output(source, target):
    if not source.exists() or not target.exists() or _is_link(source):
        return
    abandoned = target.with_name(f"{target.name}.incomplete-{time.time_ns()}-{os.getpid()}")
    _move(source, abandoned)
    _link(source, target, True)
    print(f"已保留中断构建产物：{abandoned}", flush=True)


def prepare_workspace(root, env):
    """Move known non-source paths once; links keep existing local entry points valid."""
    root = Path(root).resolve()
    home = config_home(env)
    home.mkdir(parents=True, exist_ok=True, mode=0o700)
    env["FATE_HOME"] = str(home)
    if not env.get("FATE_CACHE_DIR"):
        legacy = _legacy_cache(env)
        if legacy.exists() or legacy.is_symlink():
            _migrate(legacy, home / "cache", True)
        else:
            (home / "cache").mkdir(exist_ok=True)
        env["FATE_CACHE_DIR"] = str(home / "cache")

    paths = (
        ("config.json", "config.json", False),
        (".env", ".env", False),
        ("data", "data", True),
        ("artifacts", "artifacts", True),
        (".playwright-mcp", "tools/playwright-mcp", True),
        ("apps/server/data", "legacy/server-data", True),
        ("apps/server/dist", "build/server/dist", True),
        ("web/out", "build/web/out", True),
        ("web/.next", "build/web/.next", True),
        ("web/tsconfig.tsbuildinfo", "build/web/tsconfig.tsbuildinfo", False),
    )
    for source, destination, directory in paths:
        old_path, new_path = root / source, home / destination
        if source in ("web/out", "web/.next"):
            _recover_generated_output(old_path, new_path)
        _migrate(old_path, new_path, directory)
    for source in sorted((root / "web").glob(".next-*")):
        target = home / "build" / "web" / source.name
        _recover_generated_output(source, target)
        _migrate(source, target, True)
    env.setdefault("FATE_CONFIG", str(home / "config.json"))
    return home


def _legacy_cache(env):
    home = Path.home()
    if sys.platform == "win32":
        return Path(env.get("LOCALAPPDATA") or home / "AppData" / "Local") / "Fate" / "Cache"
    if sys.platform == "darwin":
        return home / "Library" / "Caches" / "Fate"
    return Path(env.get("XDG_CACHE_HOME") or home / ".cache") / "fate"
