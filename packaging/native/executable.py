"""Assemble a relocatable executable with its own Node and native dependencies."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import struct
import tarfile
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


def download_runtime(target, directory):
    os_name, arch = target.split("-")
    node_os = "win" if os_name == "win32" else os_name
    stem = f"node-v{NODE_VERSION}-{node_os}-{arch}"
    filename = stem + (".zip" if os_name == "win32" else ".tar.xz")
    base = f"https://nodejs.org/dist/v{NODE_VERSION}/"
    with urllib.request.urlopen(base + "SHASUMS256.txt", timeout=60) as response:
        hashes = dict(line.split()[::-1] for line in response.read().decode().splitlines())
    archive = directory / filename
    with urllib.request.urlopen(base + filename, timeout=120) as response, archive.open("wb") as output:
        shutil.copyfileobj(response, output)
    digest = hashlib.sha256()
    with archive.open("rb") as content:
        for chunk in iter(lambda: content.read(1024 * 1024), b""):
            digest.update(chunk)
    if digest.hexdigest() != hashes.get(filename):
        raise RuntimeError("Node.js archive checksum mismatch")
    if os_name == "win32":
        with ZipFile(archive) as bundle:
            bundle.extractall(directory)
    else:
        with tarfile.open(archive) as bundle:
            bundle.extractall(directory, **({"filter": "data"} if hasattr(tarfile, "data_filter") else {}))
    return directory / stem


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
    remove(modules / "@series/server")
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
    for folder in ("apps/server/dist", "apps/server/pi-web", "web/out"):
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
    # Never package the build host's isolated store or native binaries.
    for folder in ("node_modules", "apps/server/node_modules"):
        shutil.rmtree(source / folder, ignore_errors=True)
    npx = node_bin / ("npx.cmd" if target.startswith("win32-") else "npx")
    subprocess.run([str(npx), "--yes", "pnpm@12.14.0", "install", "--frozen-lockfile", "--prod",
                    "--node-linker=hoisted", "--filter", "@series/server..."],
                   cwd=source, env=env, shell=os.name == "nt", check=True)
    # The upstream web server has its own native dependencies (PTY / SQLite).
    # Reinstall for the release runtime rather than copying the build host's ABI.
    shutil.rmtree(source / "apps/server/pi-web/node_modules", ignore_errors=True)
    npm = node_bin / ("npm.cmd" if target.startswith("win32-") else "npm")
    subprocess.run([str(npm), "ci", "--omit=dev", "--no-audit", "--no-fund"],
                   cwd=source / "apps/server/pi-web", env=env, shell=os.name == "nt", check=True)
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
