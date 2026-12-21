"""Update packaged source or Docker installations from published Fate releases."""

import hashlib
import argparse
from contextlib import contextmanager
import importlib.util
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from zipfile import ZipFile
from uuid import uuid4


REPOSITORY = "https://github.com/neouks/fate"
RELEASE_API = "https://api.github.com/repos/neouks/fate/releases/latest"
VERSION = re.compile(r"v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$")
ASSET_LIMIT = 300 * 1024 * 1024


class UnsafeRollback(RuntimeError):
    """The candidate might still be using the files. Keep both copies."""


def version_tuple(value):
    match = VERSION.fullmatch(value)
    if not match:
        raise ValueError(f"无法识别正式版本：{value}")
    return tuple(map(int, match.groups()))


@contextmanager
def open_update_url(request, timeout):
    proxy = (os.environ.get("FATE_UPDATE_PROXY") or os.environ.get("https_proxy") or
             os.environ.get("HTTPS_PROXY") or os.environ.get("http_proxy") or
             os.environ.get("HTTP_PROXY") or "").strip()
    if proxy.startswith(("socks5://", "socks5h://")):
        with tempfile.TemporaryDirectory(prefix="fate-update-http-") as folder:
            output = Path(folder) / "response"
            config = f"proxy = {json.dumps(proxy)}\n"
            command = ["curl", "-q", "--config", "-", "--location", "--fail", "--silent",
                       "--show-error", "--proto", "=https", "--proto-redir", "=https",
                       "--max-time", str(timeout), "--output", str(output)]
            if request.get_method() == "HEAD":
                command.append("--head")
            command.append(request.full_url)
            try:
                result = subprocess.run(command, input=config, text=True, capture_output=True,
                                        timeout=timeout + 5, check=False)
            except (OSError, subprocess.TimeoutExpired) as error:
                raise OSError("SOCKS5 代理请求失败，请检查代理端口和 curl") from error
            if result.returncode:
                raise OSError(f"SOCKS5 代理请求失败（curl 退出码 {result.returncode}），请检查代理连接")
            with output.open("rb") as response:
                yield response
    else:
        proxies = {"http": proxy, "https": proxy} if proxy else {}
        # Explicit ProxyHandler avoids stale Windows registry proxy settings.
        opener = urllib.request.build_opener(urllib.request.ProxyHandler(proxies))
        with opener.open(request, timeout=timeout) as response:
            yield response


def latest_release(open_url=open_update_url):
    try:
        request = urllib.request.Request(RELEASE_API, headers={"Accept": "application/vnd.github+json"})
        with open_url(request, timeout=15) as response:
            release = json.loads(response.read(2 * 1024 * 1024))
        tag = release["tag_name"]
        if release["draft"] is False and release["prerelease"] is False and isinstance(tag, str) and VERSION.fullmatch(tag):
            return f"v{tag.lstrip('v')}"
    except (OSError, ValueError, KeyError, TypeError) as error:
        raise RuntimeError("无法从 GitHub 获取正式发布，请检查网络及代理端口。") from error
    raise RuntimeError("发布源没有可用的正式版本，请稍后重试。")


def host_target():
    import platform
    system = {"Linux": "linux", "Darwin": "darwin", "Windows": "windows"}.get(platform.system())
    arch = {"x86_64": "amd64", "amd64": "amd64", "x64": "amd64",
            "arm64": "arm64", "aarch64": "arm64"}.get(
        platform.machine().lower())
    if not system or not arch:
        raise RuntimeError("当前系统或架构没有对应的 Release 交付包。")
    return f"{system}_{arch}"


def source_names(target):
    # Also accept a target from a supervisor installed before the rename.
    match = re.fullmatch(r"(linux|darwin|windows|win32)[_-](amd64|x64|arm64)", target)
    if not match:
        raise ValueError(f"不支持的发布目标：{target}")
    system, arch = match.groups()
    system = "windows" if system == "win32" else system
    arch = "amd64" if arch == "x64" else arch
    legacy_system = "win32" if system == "windows" else system
    legacy_arch = "x64" if arch == "amd64" else arch
    return f"{system}_{arch}.zip", f"fate-source-{legacy_system}-{legacy_arch}.zip"


def download_source(tag, target, directory, open_url=open_update_url):
    for name in source_names(target):
        url = f"{REPOSITORY}/releases/download/{tag}/{name}"
        try:
            with open_url(urllib.request.Request(url + ".sha256"), timeout=30) as response:
                checksum = response.read(256).decode("ascii").strip()
            break
        except urllib.error.HTTPError as error:
            error.close()
        except OSError:
            continue
    else:
        raise RuntimeError("该正式发布缺少平台交付包的 SHA-256 校验文件，自动更新已停止。")
    # Once a digest is available, never downgrade to an unchecked download.
    match = re.fullmatch(rf"([a-f0-9]{{64}})  {re.escape(name)}", checksum)
    if not match:
        raise RuntimeError("Release 校验文件格式无效。")
    output = Path(directory) / name
    digest = hashlib.sha256()
    total = 0
    try:
        with open_url(urllib.request.Request(url), timeout=30) as response, output.open("wb") as stream:
            while chunk := response.read(1024 * 1024):
                total += len(chunk)
                if total > ASSET_LIMIT:
                    raise RuntimeError("Release 文件超过允许大小。")
                digest.update(chunk)
                stream.write(chunk)
        if digest.hexdigest() != match.group(1):
            raise RuntimeError("Release 文件 SHA-256 校验失败。")
    except (OSError, RuntimeError):
        output.unlink(missing_ok=True)
        raise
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
        prefix = None
        if "apps/server/package.json" not in seen:
            prefix = f"fate-{expected_version}/"
            if not all(name.startswith(prefix) for name in seen):
                raise RuntimeError("源码归档目录与发布版本不一致。")
        bundle.extractall(destination)
        if prefix:
            source = destination / prefix[:-1]
            for child in source.iterdir():
                child.rename(destination / child.name)
            source.rmdir()
        if os.name != "nt":
            for item in bundle.infolist():
                if not item.is_dir():
                    mode = (item.external_attr >> 16) & 0o777
                    if mode:
                        name = item.filename[len(prefix):] if prefix else item.filename
                        (destination / name).chmod(mode)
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
        if not process_alive(pid):
            return
    except FileNotFoundError:
        return
    except (KeyError, ValueError, PermissionError) as error:
        raise RuntimeError(f"无法确认本地服务是否停止，请检查 {lock}") from error
    raise RuntimeError(f"本地服务仍在运行（PID {pid}），请先停止后再更新。")


def process_alive(pid):
    if os.name != "nt":
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return False
        except PermissionError:
            pass
        return True
    import ctypes
    from ctypes import wintypes
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
    kernel.OpenProcess.restype = wintypes.HANDLE
    kernel.WaitForSingleObject.argtypes = (wintypes.HANDLE, wintypes.DWORD)
    kernel.WaitForSingleObject.restype = wintypes.DWORD
    kernel.CloseHandle.argtypes = (wintypes.HANDLE,)
    handle = kernel.OpenProcess(0x00100000, False, pid)
    if not handle:
        error = ctypes.get_last_error()
        if error in (6, 87, 1168):
            return False
        if error == 5:
            return True
        raise ctypes.WinError(error)
    try:
        result = kernel.WaitForSingleObject(handle, 0)
        if result == 0:
            return False
        if result == 0x102:
            return True
        raise ctypes.WinError(ctypes.get_last_error())
    finally:
        kernel.CloseHandle(handle)


def source_backup_path(root, home, version, environment=None):
    root, home = Path(root).resolve(), Path(home).resolve()
    if (root / ".git").exists():
        raise RuntimeError("当前目录是 Git 工作区，请通过 Git 更新源码；在线包更新用于 Release 安装目录。")
    current = json.loads((root / "apps/server/package.json").read_text(encoding="utf-8"))["version"]
    if version_tuple(version) <= version_tuple(current):
        raise RuntimeError(f"当前版本 v{current} 已是最新版。")
    environment = os.environ if environment is None else environment
    runtime = [home]
    if environment.get("FATE_CACHE_DIR"):
        runtime.append(Path(environment["FATE_CACHE_DIR"]).expanduser().resolve())
    if environment.get("FATE_CONFIG"):
        runtime.append((root / environment["FATE_CONFIG"]).resolve())
    for location in runtime:
        if location == root or root in location.parents:
            raise RuntimeError("交付包在线更新要求配置和缓存目录位于源码目录外。")
    for relative in ("data", ".env", "config.json", "artifacts", ".env.fate-docker.json", ".env.fate-docker.json.pending"):
        local = root / relative
        if local.exists() and local.resolve() == local:
            raise RuntimeError(f"安装目录中存在独立运行数据 {relative}，请先将其分离到配置目录。")
    previous = root.with_name(f"{root.name}.previous-v{current}")
    if previous.exists() or previous.is_symlink():
        raise RuntimeError(f"旧版本备份已存在，请先检查：{previous}")
    return previous


@contextmanager
def activate_source(root, home, archive, version, prepared=None, environment=None):
    root, home = Path(root).resolve(), Path(home).resolve()
    assert_stopped(home)
    previous = source_backup_path(root, home, version, environment)
    with tempfile.TemporaryDirectory(prefix=".fate-update-", dir=root.parent) as temporary:
        staged = prepared if prepared is not None else Path(temporary) / "source"
        if prepared is None:
            extract_source(archive, staged, version)
        old_cwd = Path.cwd()
        os.chdir(root.parent)
        try:
            root.rename(previous)
            try:
                staged.rename(root)
                yield
            except UnsafeRollback:
                raise
            except BaseException:
                failed = root.with_name(f"{root.name}.failed-v{version}-{uuid4().hex}")
                moved = False
                try:
                    if root.exists():
                        root.rename(failed)
                        moved = True
                    previous.rename(root)
                except OSError as error:
                    raise UnsafeRollback(f"未能恢复原源码，已保留上一版本目录：{previous}") from error
                if moved:
                    shutil.rmtree(failed, ignore_errors=True)
                raise
        finally:
            os.chdir(old_cwd if old_cwd.exists() else root)
    print(f"源码已更新到 v{version}；旧版本保留在 {previous}")


def install_source(root, home, archive, version, build):
    current = json.loads((Path(root) / "apps/server/package.json").read_text(encoding="utf-8"))["version"]
    if version_tuple(version) <= version_tuple(current):
        print(f"当前版本 v{current} 已是最新版。")
        return False
    with activate_source(root, home, archive, version):
        build(root, home)
    return True


def build_source(root, home, transaction=None, environment=None):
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

    env = dict(os.environ if environment is None else environment)
    env["FATE_HOME"] = str(home)
    workspace.prepare_workspace(root, env)
    node = runtime.ensure_node(runtime.user_cache_dir(env) / "node-runtime", env)
    env["FATE_ROOT"] = str(root)
    if transaction:
        if not (root / "packaging/local/artifact-transaction.mjs").is_file():
            raise RuntimeError("目标版本缺少可回滚构建入口，无法安全执行自动升级。")
        env["FATE_UPDATE_TRANSACTION"] = transaction
        env.pop("FATE_VERSION", None)
        env.pop("SERIES_VERSION", None)
    launcher = str(root / "packaging/local/launcher.mjs")
    try:
        subprocess.run([node, launcher, "build"], cwd=root, env=env, check=True)
    except BaseException:
        if transaction:
            try:
                subprocess.run([node, launcher, "rollback-update"], cwd=root, env=env, check=True)
            except (OSError, subprocess.SubprocessError) as error:
                raise UnsafeRollback("未能确认构建已恢复，已保留候选源码和上一套运行文件。") from error
        raise
    return node, env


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


def docker_config(root, home, env):
    """Use the same Compose settings on initial deployment and subsequent updates."""
    dotenv = root / ".env"
    if dotenv.is_file() and not dotenv.is_symlink():
        return dotenv  # A pre-existing Docker-only installation uses project-relative data.
    env.setdefault("FATE_DATA_DIR", str(home / "data"))
    return home / ".env"


def update_docker(root, dotenv, deploy, env=None):
    root, dotenv = Path(root).resolve(), Path(dotenv)
    env = dict(os.environ if env is None else env)
    tag = latest_release()
    image = f"ghcr.io/neouks/fate:{tag}"
    env["FATE_IMAGE"] = image
    # A unified archive also contains sources, but they belong to the OLD tag.
    env["FATE_DOCKER_UPDATE"] = "1"
    deploy(root, dotenv, env)
    if getattr(deploy, "pins_image", False):
        return image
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
        supervisor = root / "packaging/release/local_update_supervisor.py"
        if supervisor.is_file():
            sys.path.insert(0, str(supervisor.parent))
            from local_update_supervisor import update_from_cli
            update_from_cli(root, home, {**os.environ, "FATE_HOME": str(home)})
        else:
            update_source(root, home)
    else:
        paths = (root / "packaging/docker", root)
        sys.path.insert(0, str(next(p for p in paths if (p / "deploy.py").is_file())))
        from deploy import deploy
        dotenv = root / ".env"
        env = os.environ.copy()
        if (root / "packaging/local/workspace.py").is_file():
            sys.path.insert(0, str(root / "packaging/local"))
            from workspace import config_home
            dotenv = docker_config(root, args.home or config_home(env), env)
        update_docker(root, dotenv, deploy, env)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        print(f"更新失败：{error}", file=sys.stderr)
        sys.exit(1)
