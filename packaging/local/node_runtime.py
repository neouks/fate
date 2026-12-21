"""Locate or download the Node.js runtime used by the source launcher."""

import hashlib
from contextlib import contextmanager
from http.client import HTTPException
import os
import platform
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import time
import urllib.request
from zipfile import ZipFile

HERE = Path(__file__).resolve().parent
NODE_VERSION = "22.23.5"


def download_archive(url, archive):
    digest = hashlib.sha256()
    received = 0
    started = last_update = time.monotonic()
    with urllib.request.urlopen(url, timeout=12) as response, archive.open("wb") as output:
        size = response.headers.get("Content-Length", "")
        total = int(size) if size.isascii() and size.isdigit() else 0

        def report(now):
            amount = f"{received / 1048576:.1f} MiB"
            if total:
                amount += f" / {total / 1048576:.1f} MiB（{received / total:.0%}）"
            speed = received / max(now - started, 0.001) / 1048576
            print(f"Node.js 下载进度：{amount}，平均 {speed:.1f} MiB/s", flush=True)

        report(started)
        while chunk := response.read1(256 * 1024):
            output.write(chunk)
            digest.update(chunk)
            received += len(chunk)
            now = time.monotonic()
            if now - last_update >= 1:
                report(now)
                last_update = now
        report(time.monotonic())
    return digest.hexdigest()


def download_runtime(target, directory):
    os_name, arch = target.split("-")
    node_os = "win" if os_name == "win32" else os_name
    stem = f"node-v{NODE_VERSION}-{node_os}-{arch}"
    filename = stem + (".zip" if os_name == "win32" else ".tar.xz")
    expected = dict(line.split()[::-1] for line in
                    (HERE.parent / "node-checksums.txt").read_text().splitlines()).get(filename)
    if not expected:
        raise RuntimeError(f"Node.js 校验文件中缺少 {filename}")
    archive = directory / filename
    sources = [line[5:] for line in (HERE.parent / "mirrors.txt").read_text().splitlines() if line.startswith("node ")]
    preferred = os.environ.get("FATE_NODE_MIRROR", "").strip()
    if preferred:
        sources.insert(0, preferred)
    for source in dict.fromkeys(url.rstrip("/") for url in sources):
        try:
            print(f"正在下载 Node.js {NODE_VERSION}（{source}）…", flush=True)
            actual = download_archive(f"{source}/v{NODE_VERSION}/{filename}", archive)
            print("正在校验 Node.js 安装包…", flush=True)
            if actual != expected:
                raise ValueError("SHA-256 校验失败")
            break
        except (HTTPException, OSError, ValueError) as error:
            archive.unlink(missing_ok=True)
            print(f"Node.js 下载失败：{error}", flush=True)
    else:
        raise RuntimeError(f"无法下载并校验 {filename}")
    print("正在解压 Node.js 安装包…", flush=True)
    if os_name == "win32":
        with ZipFile(archive) as bundle:
            bundle.extractall(directory)
    else:
        with tarfile.open(archive) as bundle:
            bundle.extractall(directory, **({"filter": "data"} if hasattr(tarfile, "data_filter") else {}))
    return directory / stem


def user_cache_dir(env):
    override = env.get("FATE_CACHE_DIR", "").strip()
    if override:
        return Path(override).expanduser().resolve()
    from workspace import config_home
    return config_home(env) / "cache"


@contextmanager
def runtime_lock(file):
    with file.open("a+b") as stream:
        if stream.tell() == 0:
            stream.write(b"\0")
            stream.flush()
        stream.seek(0)
        try:
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as error:
            raise RuntimeError("另一个部署进程正在准备 Node.js，请等待完成后重试") from error
        yield


def ensure_node(cache, env):
    def supported(binary):
        try:
            version = subprocess.check_output([str(binary), "-p", "process.versions.node"], text=True,
                                              stderr=subprocess.DEVNULL, timeout=8)
            return tuple(map(int, version.strip().split("."))) >= (22, 19, 0)
        except (OSError, ValueError, subprocess.SubprocessError):
            return False

    existing = shutil.which("node", path=env.get("PATH"))
    npm = shutil.which("npm", path=env.get("PATH"))
    if existing and npm and supported(existing):
        return existing

    host = {"Darwin": "darwin", "Linux": "linux", "Windows": "win32"}.get(platform.system())
    arch = {"arm64": "arm64", "aarch64": "arm64", "x86_64": "x64", "amd64": "x64"}.get(platform.machine().lower())
    if not host or not arch:
        raise ValueError("当前平台不支持自动安装 Node.js，请安装 Node.js 22.19+（含 npm）。")
    bin_dir = Path(".") if host == "win32" else Path("bin")
    binary = "node.exe" if host == "win32" else "node"
    runtime_name = f"node-v{NODE_VERSION}-{host}-{arch}"
    destination = cache / runtime_name
    node = destination / bin_dir / binary
    npm_cli = Path("node_modules/npm/bin/npm-cli.js") if host == "win32" else Path("lib/node_modules/npm/bin/npm-cli.js")

    def usable(directory):
        return (directory / npm_cli).is_file() and supported(directory / bin_dir / binary)

    if not usable(destination):
        cache.mkdir(parents=True, exist_ok=True)
        with runtime_lock(cache / (runtime_name + ".lock")):
            if not usable(destination):
                with tempfile.TemporaryDirectory(prefix=".node-download-", dir=cache) as work:
                    downloaded = download_runtime(f"{host}-{arch}", Path(work))
                    if not usable(downloaded):
                        raise RuntimeError("已下载的 Node.js 无法运行或缺少 npm，已保留原缓存")
                    previous = Path(work) / "previous"
                    if destination.exists() or destination.is_symlink():
                        destination.rename(previous)
                    try:
                        downloaded.rename(destination)
                    except OSError:
                        if previous.exists() or previous.is_symlink():
                            previous.rename(destination)
                        raise
    if not usable(destination):
        raise RuntimeError("自动安装的 Node.js 无法启动")
    env["PATH"] = str(node.parent) + os.pathsep + env.get("PATH", "")
    return str(node)
