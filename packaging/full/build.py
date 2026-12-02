"""Build a selected Linux architecture and package its loadable Docker image."""

import argparse
import json
from pathlib import Path
import platform
import shutil
import subprocess
import tarfile
import tempfile
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
BUNDLE = "fate-full"
ROOT_FILES = ("package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml")
SERVER_FILES = ("package.json", "tsconfig.json")
SERVER_SCRIPTS = ("prepare-pty.mjs", "copy-assets.mjs")
WEB_FILES = (
    "package.json", "package-lock.json", "next.config.mjs", "next-env.d.ts",
    "tsconfig.json", "postcss.config.mjs",
)
PACKAGE_FILES = (
    ".dockerignore", ".env.example", "Dockerfile", "compose.yaml",
    "start.sh", "start.command", "start.cmd", "configure-port.ps1", "build-package.sh",
    "build-package.cmd", "build.py", "README.md",
)
DIRECTORIES = (
    "patches", "integrations", "apps/server/src", "web/src", "web/public",
    "web/media", "skills",
)


def copy_source(source: Path, target: Path) -> None:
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
    host_arch = "arm64" if platform.machine().lower() in ("arm64", "aarch64") else "amd64"
    parser.add_argument("--platform", choices=("linux/amd64", "linux/arm64"), default=f"linux/{host_arch}")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    source = args.source.resolve()
    for name in (*ROOT_FILES, "apps/server/src/index.ts", "web/src/app", "web/LICENSE"):
        if not (source / name).exists():
            parser.error(f"Fate source missing: {source / name}")
    output = (args.output or Path(f"fate-full-{args.platform.replace('/', '-')}.zip")).resolve()
    output.parent.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory(prefix="fate-full-build-") as temporary:
        context = Path(temporary) / "context"
        context.mkdir()
        copy_source(source, context)
        staged = Path(temporary) / BUNDLE
        staged.mkdir()
        if not shutil.which("docker"):
            parser.error("Docker with Buildx is required")
        version = json.loads((source / "apps/server/package.json").read_text())["version"]
        image = f"fate:{version}-{args.platform.replace('/', '-')}"
        archive_path = staged / "fate-image.tar"
        subprocess.run(["docker", "buildx", "build", "--platform", args.platform,
                        "--tag", image, "--load",
                        "--file", "Dockerfile", "."], cwd=context, check=True)
        subprocess.run(["docker", "image", "save", "--output", str(archive_path), image], check=True)
        with tarfile.open(archive_path) as archive:
            manifest = json.load(archive.extractfile("manifest.json"))
            config = json.load(archive.extractfile(manifest[0]["Config"]))
            if f"{config['os']}/{config['architecture']}" != args.platform:
                raise RuntimeError("Built image platform does not match the selected target")
        for name in ("start.sh", "start.command", "start.cmd", "configure-port.ps1", ".env.example", "README.md"):
            shutil.copy2(HERE / name, staged / name)
        shutil.copytree(context / "skills", staged / "skills")
        shutil.copy2(context / "LICENSE", staged / "LICENSE")
        compose = (HERE / "compose.yaml").read_text(encoding="utf-8")
        compose = compose.replace("    image: postgres:16-alpine", f"    image: postgres:16-alpine\n    platform: {args.platform}")
        compose = compose.replace("    build:\n      context: .\n      dockerfile: Dockerfile",
                                  f"    image: {image}\n    platform: {args.platform}\n    pull_policy: never")
        (staged / "compose.yaml").write_text(compose, encoding="utf-8")
        (staged / "release.json").write_text(json.dumps({"kind": "docker", "platform": args.platform,
                                                      "version": version, "image": image}, indent=2) + "\n")
        with tempfile.TemporaryDirectory(prefix=".fate-full-zip-", dir=output.parent) as zip_dir:
            candidate = Path(zip_dir) / output.name
            with ZipFile(candidate, "w", compression=ZIP_DEFLATED) as archive:
                for path in sorted(staged.rglob("*")):
                    if path.is_file():
                        add_file(archive, path, f"{BUNDLE}/{path.relative_to(staged).as_posix()}")
            with ZipFile(candidate) as archive:
                bad_entry = archive.testzip()
                if bad_entry:
                    raise RuntimeError(f"Corrupt ZIP entry: {bad_entry}")
            candidate.replace(output)
    print(output)


if __name__ == "__main__":
    main()
