"""Build an executable release with bundled runtime and target-native dependencies."""

import argparse
import os
from pathlib import Path
import platform
import shutil
import subprocess
import tempfile
import uuid
import sys
sys.dont_write_bytecode = True
from executable import download_runtime, desktop, ensure_build_node
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
BUNDLE = "fate-native"
ROOT_FILES = ("package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml")
SERVER_FILES = ("package.json", "tsconfig.json")
SERVER_SCRIPTS = ("prepare-pty.mjs", "copy-assets.mjs")
WEB_FILES = (
    "package.json", "package-lock.json", "next.config.mjs", "next-env.d.ts",
    "tsconfig.json", "postcss.config.mjs",
)
PACKAGE_FILES = (
    "launcher.mjs", "config.example.json", "start.sh", "start.command",
    "start.cmd", "start.py", "database.py", "build-package.sh", "build-package.cmd", "build.py", "README.md",
)
DIRECTORIES = (
    "patches", "apps/server/src", "web/src", "web/public", "web/media", "skills",
)
TARGETS = ("linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64", "win32-x64", "win32-arm64")


def stage_source(source: Path, target: Path) -> None:
    for name in ROOT_FILES:
        shutil.copy2(source / name, target / name)
    (target / "packaging").mkdir()
    for name in ("mirrors.txt", "npm-mirrors.mjs"):
        shutil.copy2(source / "packaging" / name, target / "packaging" / name)
    for base, names in (("apps/server", SERVER_FILES), ("web", WEB_FILES)):
        (target / base).mkdir(parents=True, exist_ok=True)
        for name in names:
            shutil.copy2(source / base / name, target / base / name)
    (target / "apps/server/scripts").mkdir(parents=True)
    for name in SERVER_SCRIPTS:
        shutil.copy2(source / "apps/server/scripts" / name, target / "apps/server/scripts" / name)
    for name in DIRECTORIES:
        shutil.copytree(
            source / name, target / name,
            ignore=shutil.ignore_patterns(".DS_Store", "node_modules", "__pycache__", "*.pyc"),
        )
    for name in PACKAGE_FILES:
        shutil.copy2(HERE / name, target / name)
    shutil.copy2(source / "web/LICENSE", target / "LICENSE")


def add_file(archive: ZipFile, path: Path, name: str) -> None:
    mode = 0o755 if path.stat().st_mode & 0o111 else 0o644
    info = ZipInfo.from_file(path, name)
    info.compress_type = ZIP_DEFLATED
    info.create_system = 3
    info.external_attr = (0o100000 | mode) << 16
    with path.open("rb") as content, archive.open(info, "w") as entry:
        shutil.copyfileobj(content, entry)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, default=ROOT if (ROOT / "pnpm-lock.yaml").is_file() else HERE)
    host_os = {"Windows": "win32", "Darwin": "darwin", "Linux": "linux"}.get(platform.system(), "linux")
    host_arch = "arm64" if platform.machine().lower() in ("arm64", "aarch64") else "x64"
    parser.add_argument("--target", choices=TARGETS, default=f"{host_os}-{host_arch}")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    source = args.source.resolve()
    for name in (*ROOT_FILES, "apps/server/src/index.ts", "web/src/app", "web/LICENSE"):
        if not (source / name).exists():
            parser.error(f"Fate source missing: {source / name}")
    output = (args.output or Path(f"fate-native-{args.target}.zip")).resolve()
    output.parent.mkdir(parents=True, exist_ok=True)

    linux = args.target.startswith("linux-")
    if linux:
        if not shutil.which("docker"):
            parser.error("Linux 可执行包需要 Docker / Buildx 构建目标架构的原生模块。")
    elif not args.target.startswith(host_os + "-"):
        parser.error("Windows/macOS 可执行包须在对应操作系统构建；Linux 可在任意系统通过 Docker 构建。")
    elif not shutil.which("cl" if host_os == "win32" else "cc"):
        parser.error("需要 C 编译器：macOS 安装 Xcode Command Line Tools；Windows 使用 MSVC Developer Command Prompt。")

    with tempfile.TemporaryDirectory(prefix="fate-native-build-") as temporary:
        workspace = Path(temporary) / "source"
        workspace.mkdir()
        stage_source(source, workspace)
        staged = Path(temporary) / BUNDLE
        env = os.environ.copy()
        env.pop("FATE_ROOT", None)
        env["CI"] = "true"
        runtime = None
        if not linux:
            runtime = download_runtime(args.target, Path(temporary))
            node_bin = runtime if host_os == "win32" else runtime / "bin"
            env["PATH"] = str(node_bin) + os.pathsep + env.get("PATH", "")
        node = ensure_build_node(source / "artifacts" / "node-runtime", env)
        subprocess.run([node, "launcher.mjs", "build"], cwd=workspace, env=env, check=True)
        if linux:
            native = workspace / "packaging/native"
            shutil.copytree(HERE, native, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
            (workspace / ".dockerignore").write_text("**/node_modules\n**/.next\n**/__pycache__\n")
            arch = "amd64" if args.target.endswith("x64") else "arm64"
            tag = "fate-native-build:" + uuid.uuid4().hex
            container = None
            try:
                subprocess.run(["docker", "buildx", "build", "--platform", f"linux/{arch}", "--load",
                                "-t", tag, "-f", "packaging/native/Executable.Dockerfile", "."], cwd=workspace, check=True)
                container = subprocess.check_output(["docker", "create", "--platform", f"linux/{arch}", tag], text=True).strip()
                staged.mkdir()
                subprocess.run(["docker", "cp", container + ":/release/.", str(staged)], check=True)
            finally:
                if container:
                    subprocess.run(["docker", "rm", "-f", container], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                subprocess.run(["docker", "image", "rm", tag], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        else:
            desktop(workspace, staged, args.target, runtime)
        with tempfile.TemporaryDirectory(prefix=".fate-native-zip-", dir=output.parent) as zip_dir:
            candidate = Path(zip_dir) / output.name
            with ZipFile(candidate, "w", compression=ZIP_DEFLATED) as archive:
                for directory, subdirs, files in os.walk(staged):
                    subdirs[:] = sorted(subdirs)
                    for filename in sorted(files):
                        if filename.endswith(".tsbuildinfo"):
                            continue
                        path = Path(directory) / filename
                        add_file(archive, path, f"{BUNDLE}/{path.relative_to(staged).as_posix()}")
            with ZipFile(candidate) as archive:
                bad_entry = archive.testzip()
                if bad_entry:
                    raise RuntimeError(f"Corrupt ZIP entry: {bad_entry}")
            candidate.replace(output)
    print(output)


if __name__ == "__main__":
    main()
