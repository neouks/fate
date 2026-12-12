"""Update packaged source or Docker installations from published Fate releases."""

import hashlib
import argparse
import importlib.util
import json
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys
import tempfile
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from zipfile import ZipFile


REPOSITORY = "https://github.com/neouks/fate"
FEED = REPOSITORY + "/releases.atom"
VERSION = re.compile(r"v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$")
ASSET_LIMIT = 300 * 1024 * 1024


def version_tuple(value):
    match = VERSION.fullmatch(value)
    if not match:
        raise ValueError(f"无法识别正式版本：{value}")
    return tuple(map(int, match.groups()))


def latest_release(open_url=urllib.request.urlopen):
    request = urllib.request.Request(FEED, headers={"Accept": "application/atom+xml"})
    with open_url(request, timeout=15) as response:
        feed = ET.fromstring(response.read(2 * 1024 * 1024))
    releases = []
    for entry in feed.findall("{http://www.w3.org/2005/Atom}entry"):
        link = entry.find("{http://www.w3.org/2005/Atom}link[@rel='alternate']")
        if link is None:
            continue
        url = urllib.parse.urlsplit(link.get("href", ""))
        if url.scheme != "https" or url.netloc != "github.com":
            continue
        match = re.fullmatch(r"/neouks/fate/releases/tag/(v\d+\.\d+\.\d+)", url.path)
        if match:
            releases.append(match.group(1))
    if not releases:
        raise RuntimeError("发布源没有可用的正式版本，请稍后重试。")
    tag = max(releases, key=version_tuple)
    asset = f"{REPOSITORY}/releases/download/{tag}/fate-updater.py"
    try:
        with open_url(urllib.request.Request(asset, method="HEAD"), timeout=15):
            pass
    except OSError as error:
        raise RuntimeError("最新版本的发布文件尚未就绪，请稍后重试。") from error
    return tag


def host_target():
    import platform
    system = {"Linux": "linux", "Darwin": "darwin", "Windows": "win32"}.get(platform.system())
    arch = {"x86_64": "x64", "amd64": "x64", "arm64": "arm64", "aarch64": "arm64"}.get(
        platform.machine().lower())
    if not system or not arch:
        raise RuntimeError("当前系统或架构没有对应的 Release 交付包。")
    return f"{system}-{arch}"


def download_source(tag, target, directory, open_url=urllib.request.urlopen):
    name = f"fate-source-{target}.zip"
    url = f"{REPOSITORY}/releases/download/{tag}/{name}"
    checksum_url = url + ".sha256"
    with open_url(urllib.request.Request(checksum_url), timeout=30) as response:
        checksum = response.read(256).decode("ascii").strip()
    match = re.fullmatch(rf"([a-f0-9]{{64}})  {re.escape(name)}", checksum)
    if not match:
        raise RuntimeError("Release 校验文件格式无效。")
    output = Path(directory) / name
    digest = hashlib.sha256()
    total = 0
    with open_url(urllib.request.Request(url), timeout=30) as response, output.open("wb") as stream:
        while chunk := response.read(1024 * 1024):
            total += len(chunk)
            if total > ASSET_LIMIT:
                raise RuntimeError("Release 文件超过允许大小。")
            digest.update(chunk)
            stream.write(chunk)
    if digest.hexdigest() != match.group(1):
        raise RuntimeError("Release 文件 SHA-256 校验失败。")
    return output


def extract_source(archive, destination, expected_version):
    destination = Path(destination)
    destination.mkdir()
    with ZipFile(archive) as bundle:
        seen = set()
        size = 0
        for item in bundle.infolist():
            path = PurePosixPath(item.filename)
            if (not item.filename or "\\" in item.filename or path.is_absolute() or
                    any(part in (".", "..") for part in path.parts) or item.filename in seen):
                raise RuntimeError("Release 包包含无效路径。")
            seen.add(item.filename)
            mode = item.external_attr >> 16
            if (mode & 0o170000) not in (0, 0o100000, 0o040000):
                raise RuntimeError("Release 包包含不允许的链接或设备文件。")
            size += item.file_size
            if size > ASSET_LIMIT or len(seen) > 20000:
                raise RuntimeError("Release 包解压大小超过限制。")
        bundle.extractall(destination)
        if os.name != "nt":
            for item in bundle.infolist():
                if not item.is_dir():
                    mode = (item.external_attr >> 16) & 0o777
                    if mode:
                        (destination / item.filename).chmod(mode)
    for name in ("apps/server/package.json", "web/package.json"):
        if json.loads((destination / name).read_text(encoding="utf-8"))["version"] != expected_version:
            raise RuntimeError("Release 包版本与发布标签不一致。")
    if not (destination / "packaging/local/launcher.mjs").is_file():
        raise RuntimeError("Release 包缺少本地部署入口。")


def assert_stopped(home):
    lock = Path(home) / ".local-deployment.lock"
    if not lock.exists():
        return
    try:
        pid = int(json.loads(lock.read_text(encoding="utf-8"))["pid"])
        os.kill(pid, 0)
    except (FileNotFoundError, ProcessLookupError):
        return
    except (KeyError, ValueError, PermissionError) as error:
        raise RuntimeError(f"无法确认本地服务是否停止，请检查 {lock}") from error
    raise RuntimeError(f"本地服务仍在运行（PID {pid}），请先停止后再更新。")


def install_source(root, home, archive, version, build):
    root, home = Path(root).resolve(), Path(home).resolve()
    assert_stopped(home)
    if (root / ".git").exists():
        raise RuntimeError("当前目录是 Git 工作区，请通过 Git 更新源码；在线包更新用于 Release 安装目录。")
    current = json.loads((root / "apps/server/package.json").read_text(encoding="utf-8"))["version"]
    if version_tuple(version) <= version_tuple(current):
        print(f"当前版本 v{current} 已是最新版。")
        return False
    with tempfile.TemporaryDirectory(prefix=".fate-update-", dir=root.parent) as temporary:
        staged = Path(temporary) / "source"
        extract_source(archive, staged, version)
        previous = root.with_name(f"{root.name}.previous-v{current}")
        if previous.exists():
            raise RuntimeError(f"旧版本备份已存在，请先检查：{previous}")
        old_cwd = Path.cwd()
        os.chdir(root.parent)
        try:
            root.rename(previous)
            try:
                staged.rename(root)
                build(root, home)
            except BaseException:
                failed = Path(temporary) / "failed"
                if root.exists():
                    root.rename(failed)
                previous.rename(root)
                raise
        finally:
            os.chdir(old_cwd if old_cwd.exists() else root)
    print(f"源码已更新到 v{version}；旧版本保留在 {previous}")
    return True


def build_source(root, home):
    def load_updated_module(name):
        path = root / "packaging/local" / f"{name}.py"
        spec = importlib.util.spec_from_file_location(f"fate_updated_{name}", path)
        if spec is None or spec.loader is None:
            raise RuntimeError(f"无法加载新版本部署模块：{path}")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module

    runtime = load_updated_module("node_runtime")
    workspace = load_updated_module("workspace")

    env = os.environ.copy()
    env["FATE_HOME"] = str(home)
    workspace.prepare_workspace(root, env)
    node = runtime.ensure_node(runtime.user_cache_dir(env) / "node-runtime", env)
    env["FATE_ROOT"] = str(root)
    subprocess.run([node, str(root / "packaging/local/launcher.mjs"), "build"],
                   cwd=root, env=env, check=True)


def update_source(root, home, build=build_source):
    root = Path(root).resolve()
    current = json.loads((root / "apps/server/package.json").read_text(encoding="utf-8"))["version"]
    tag = latest_release()
    if version_tuple(tag) <= version_tuple(current):
        print(f"当前版本 v{current} 已是最新版。")
        return False
    assert_stopped(home)
    with tempfile.TemporaryDirectory(prefix=".fate-download-") as temporary:
        archive = download_source(tag, host_target(), temporary)
        return install_source(root, home, archive, tag[1:], build)


def update_docker(root, dotenv, deploy, env=None):
    root, dotenv = Path(root).resolve(), Path(dotenv)
    env = dict(os.environ if env is None else env)
    tag = latest_release()
    image = f"ghcr.io/neouks/fate:{tag}"
    env["FATE_IMAGE"] = image
    deploy(root, dotenv, env)
    destination = dotenv.resolve() if dotenv.is_symlink() else dotenv
    destination.parent.mkdir(parents=True, exist_ok=True)
    lines = destination.read_text(encoding="utf-8-sig").splitlines() if destination.exists() else []
    lines = [line for line in lines if not line.startswith("FATE_IMAGE=")]
    lines.append(f"FATE_IMAGE={image}")
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=destination.parent,
                                     prefix=".fate-env-", delete=False) as stream:
        stream.write("\n".join(lines) + "\n")
        staged = Path(stream.name)
    try:
        if destination.exists():
            staged.chmod(destination.stat().st_mode)
        staged.replace(destination)
    finally:
        staged.unlink(missing_ok=True)
    print(f"Docker 已更新到 {image}，并保存镜像版本。")
    return image


def main(argv=None):
    parser = argparse.ArgumentParser(description="更新 Fate Release 安装")
    parser.add_argument("kind", choices=("source", "docker"))
    parser.add_argument("root", type=Path, help="Fate 安装目录")
    parser.add_argument("--home", type=Path, help="本地部署用户配置目录")
    args = parser.parse_args(argv)
    root = args.root.resolve()
    if args.kind == "source":
        sys.path.insert(0, str(root / "packaging/local"))
        from workspace import config_home
        home = args.home or config_home(os.environ)
        update_source(root, home)
    else:
        paths = (root / "packaging/docker", root)
        sys.path.insert(0, str(next(p for p in paths if (p / "deploy.py").is_file())))
        from deploy import deploy
        update_docker(root, root / ".env", deploy)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        print(f"更新失败：{error}", file=sys.stderr)
        sys.exit(1)
