"""Package compiled Fate code; native dependencies install on the selected target."""

import argparse
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import tempfile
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
GENERATED_DIRS = {"node_modules", ".next", "data", "coverage", "__pycache__"}
TARGETS = ("linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64", "win32-x64", "win32-arm64")


def stage_source(source: Path, target: Path) -> None:
    for name in ROOT_FILES:
        shutil.copy2(source / name, target / name)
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
    mode = 0o755 if path.name in ("start.sh", "start.command", "build-package.sh") else 0o644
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

    with tempfile.TemporaryDirectory(prefix="fate-native-build-") as temporary:
        staged = Path(temporary) / BUNDLE
        staged.mkdir()
        stage_source(source, staged)
        if not shutil.which("node") or not shutil.which("npm") or not shutil.which("npx"):
            parser.error("Node.js 22.19+ with npm and npx is required")
        env = os.environ.copy()
        env.pop("FATE_ROOT", None)
        subprocess.run(["node", "launcher.mjs", "build"], cwd=staged, env=env, check=True)
        (staged / "release.json").write_text(json.dumps({
            "kind": "native", "target": args.target,
            "version": json.loads((source / "apps/server/package.json").read_text())["version"],
            "dependencies": "install-on-target",
        }, indent=2) + "\n", encoding="utf-8")
        with tempfile.TemporaryDirectory(prefix=".fate-native-zip-", dir=output.parent) as zip_dir:
            candidate = Path(zip_dir) / output.name
            with ZipFile(candidate, "w", compression=ZIP_DEFLATED) as archive:
                for directory, subdirs, files in os.walk(staged):
                    subdirs[:] = sorted(name for name in subdirs if name not in GENERATED_DIRS)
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
