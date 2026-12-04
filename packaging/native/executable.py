"""Assemble a relocatable executable with its own Node and native dependencies."""

import argparse
import hashlib
from http.client import HTTPException
import json
import os
import platform
from pathlib import Path
import shutil
import subprocess
import struct
import tarfile
import tempfile
import time
import urllib.request
from zipfile import ZipFile

HERE = Path(__file__).resolve().parent
NODE_VERSION = "22.23.5"


def verify_executable(entry, target):
    data = entry.read_bytes()
    if target.startswith("win32-"):
        offset = struct.unpack_from("<I", data, 0x3c)[0]
        actual = struct.unpack_from("<H", data, offset + 4)[0]
        expected = 0xAA64 if target.endswith("arm64") else 0x8664
    elif target.startswith("darwin-"):
        actual = struct.unpack_from("<I", data, 4)[0]
        expected = 0x100000C if target.endswith("arm64") else 0x1000007
    else:
        actual = struct.unpack_from("<H", data, 18)[0]
        expected = 183 if target.endswith("arm64") else 62
    if actual != expected:
        raise RuntimeError(f"启动器架构与 {target} 不符，请使用对应架构的编译器。")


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


def ensure_build_node(cache, env):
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
    destination = cache / f"node-v{NODE_VERSION}-{host}-{arch}"
    node = destination / bin_dir / binary
    if not supported(node):
        cache.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix=".node-download-", dir=cache) as work:
            downloaded = download_runtime(f"{host}-{arch}", Path(work))
            try:
                downloaded.rename(destination)
            except OSError:
                if not supported(node):
                    raise
    if not supported(node):
        raise RuntimeError("自动安装的 Node.js 无法启动")
    env["PATH"] = str(node.parent) + os.pathsep + env.get("PATH", "")
    return str(node)


def prune_release(output, target):
    """Trim deployment-only files, without deleting runtime TS, docs or licenses."""
    modules = output / "resources/node_modules"
    removed = 0

    def remove(item):
        nonlocal removed
        if item.is_dir():
            removed += sum(p.stat().st_size for p in item.rglob("*") if p.is_file())
            shutil.rmtree(item)
        elif item.is_file():
            removed += item.stat().st_size
            item.unlink()

    # pnpm's workspace link was dereferenced during copying: the real server
    # already lives in resources/apps/server, including its nested dependencies.
    remove(modules / "@fate/server")
    pty = modules / "node-pty"
    if (pty / "prebuilds").is_dir():
        for platform_dir in (pty / "prebuilds").iterdir():
            if platform_dir.name != target:
                remove(platform_dir)
    # Installation has copied the target's ConPTY DLLs beside its native module.
    # Keep build/Release and target prebuilds (including helpers and DLLs).
    remove(pty / "third_party")
    for name in ("pi-web-fetch-demo.mp4", "banner.png"):
        remove(modules / "pi-web-access" / name)
    remove(modules / "@earendil-works/pi-coding-agent/docs/images")
    # Only debug metadata and type declarations; arbitrary .ts, .map and images
    # may be used at runtime by extensions and are deliberately retained.
    suffixes = (".js.map", ".mjs.map", ".cjs.map", ".d.ts", ".d.mts", ".d.cts",
                ".d.ts.map", ".d.mts.map", ".d.cts.map", ".pdb", ".tsbuildinfo")
    for directory in (output / "resources", output / "runtime"):
        for item in directory.rglob("*"):
            if item.is_file() and item.name.endswith(suffixes):
                remove(item)
    print(f"Release trimmed: {removed / 1024 / 1024:.1f} MiB of non-runtime files", flush=True)


def assemble(source, output, target, runtime):
    resources = output / "resources"
    resources.mkdir(parents=True)
    windows = target.startswith("win32-")
    if windows:
        shutil.copytree(runtime, output / "runtime", ignore=shutil.ignore_patterns("*.pdb", "install_tools.bat"))
    else:
        binary_dir = output / "runtime/bin"
        binary_dir.mkdir(parents=True)
        shutil.copy2(runtime / "bin/node", binary_dir / "node")
        shutil.copytree(runtime / "lib/node_modules/npm", output / "runtime/lib/node_modules/npm")
        # Do not dereference npm's CLI symlinks into bin/: their relative requires would break.
        for name in ("npm", "npx"):
            shim = binary_dir / name
            shim.write_text('#!/bin/sh\nbase=${0%/*}\nexec "$base/node" "$base/../lib/node_modules/npm/bin/' + name + '-cli.js" "$@"\n')
            shim.chmod(0o755)
        if (runtime / "LICENSE").exists():
            shutil.copy2(runtime / "LICENSE", output / "runtime/LICENSE")
    # Hoisted installs contain real directories. Dereference file links for ZIP/Windows compatibility.
    shutil.copytree(source / "node_modules", resources / "node_modules")
    for folder in ("apps/server/dist", "web/out"):
        shutil.copytree(source / folder, resources / folder)
    if (source / "apps/server/node_modules").exists():
        shutil.copytree(source / "apps/server/node_modules", resources / "apps/server/node_modules")
    shutil.copy2(source / "apps/server/package.json", resources / "apps/server/package.json")
    shutil.copytree(source / "skills", output / "skills", ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
    shutil.copy2(HERE / "boot.mjs", resources / "boot.mjs")
    shutil.copy2(HERE / "config.example.json", output / "config.example.json")
    shutil.copy2(HERE / "README.md", output / "README.md")
    shutil.copy2(source / "LICENSE", output / "LICENSE")
    version = json.loads((source / "apps/server/package.json").read_text())["version"]
    (output / "release.json").write_text(json.dumps({"kind": "executable", "target": target,
        "version": version, "node": NODE_VERSION, "dependencies": "bundled"}, indent=2) + "\n")
    prune_release(output, target)
    entry = output / ("fate.exe" if windows else "fate")
    if windows:
        subprocess.run(["cl", "/nologo", "/O2", "/MT", str(HERE / "entry.c"), f"/Fe:{entry}"], cwd=source, check=True)
    else:
        command = ["cc", "-O2", "-Wall", "-Wextra", str(HERE / "entry.c"), "-o", str(entry)]
        if target.startswith("darwin-"):
            command += ["-arch", "arm64" if target.endswith("arm64") else "x86_64"]
        subprocess.run(command, cwd=source, check=True)
        if target.startswith("darwin-"):
            subprocess.run(["codesign", "--force", "--sign", "-", str(entry)], check=True)
    verify_executable(entry, target)


def desktop(source, output, target, runtime):
    node_bin = runtime if target.startswith("win32-") else runtime / "bin"
    node = node_bin / ("node.exe" if target.startswith("win32-") else "node")
    actual = subprocess.check_output([str(node), "-p", "process.platform+'-'+process.arch"], text=True).strip()
    if actual != target:
        raise RuntimeError(f"Runtime target mismatch: {actual} != {target}")
    env = {**os.environ, "PATH": str(node_bin) + os.pathsep + os.environ.get("PATH", ""), "CI": "true"}
    env["FATE_ROOT"] = str(source)
    # Never package the build host's isolated store or native binaries.
    for folder in ("node_modules", "apps/server/node_modules"):
        shutil.rmtree(source / folder, ignore_errors=True)
    subprocess.run([str(node), "launcher.mjs", "install-release"], cwd=source, env=env, check=True)
    assemble(source, output, target, runtime)
    entry = output / ("fate.exe" if target.startswith("win32-") else "fate")
    subprocess.run([str(entry), "--check-runtime"], cwd=output.parent, env={**env, "PATH": ""}, check=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--target", required=True)
    parser.add_argument("--runtime", type=Path, required=True)
    args = parser.parse_args()
    assemble(args.source, args.output, args.target, args.runtime)
