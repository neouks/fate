"""Link the source checkout to the current user-level runtime layout."""

from pathlib import Path
import stat
import subprocess
import sys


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


def _is_link(source):
    if source.is_symlink():
        return True
    if sys.platform != "win32":
        return False
    try:
        return bool(source.lstat().st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT)
    except FileNotFoundError:
        return False


def _ensure_link(source, target, directory):
    if directory:
        target.mkdir(parents=True, exist_ok=True)
    if _is_link(source):
        if source.resolve() != target.resolve():
            raise FileExistsError(f"项目路径不是当前用户目录的链接，请手动检查：{source}")
        return
    if source.exists():
        raise FileExistsError(f"项目路径已有独立内容，请手动检查：{source}")
    if directory or sys.platform != "win32":
        source.parent.mkdir(parents=True, exist_ok=True)
        _link(source, target, directory)


def prepare_workspace(root, env):
    """Create current runtime directories and stable links without moving old data."""
    root = Path(root).resolve()
    # Reuse the interpreter that actually launched Fate, including Windows py.exe
    # installations whose directory is absent from PATH.
    env["FATE_PYTHON_EXECUTABLE"] = sys.executable
    env["npm_config_python"] = sys.executable
    env["PYTHONUTF8"] = "1"
    home = config_home(env)
    home.mkdir(parents=True, exist_ok=True, mode=0o700)
    env["FATE_HOME"] = str(home)
    cache = Path(env.get("FATE_CACHE_DIR") or home / "cache").expanduser().resolve()
    cache.mkdir(parents=True, exist_ok=True)
    env["FATE_CACHE_DIR"] = str(cache)

    paths = (
        ("config.json", "config.json", False),
        (".env", ".env", False),
        ("data", "data", True),
        ("artifacts", "artifacts", True),
        (".playwright-mcp", "tools/playwright-mcp", True),
        ("apps/server/dist", "build/server/dist", True),
        ("web/out", "build/web/out", True),
        ("web/.next", "build/web/.next", True),
        ("web/tsconfig.tsbuildinfo", "build/web/tsconfig.tsbuildinfo", False),
    )
    for source, destination, directory in paths:
        _ensure_link(root / source, home / destination, directory)
    env.setdefault("FATE_CONFIG", str(home / "config.json"))
    return home
