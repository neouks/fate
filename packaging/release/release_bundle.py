"""Build one checksummed local and Docker deployment archive per host."""

import hashlib
import json
import os
import re
from pathlib import Path
import stat
import tempfile
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

TARGETS = (
    ("linux_amd64", "Linux x64", "linux/amd64", "./fate.sh"),
    ("linux_arm64", "Linux ARM64", "linux/arm64", "./fate.sh"),
    ("darwin_amd64", "macOS Intel", "linux/amd64", "./fate.sh"),
    ("darwin_arm64", "macOS Apple Silicon", "linux/arm64", "./fate.sh"),
    ("windows_amd64", "Windows x64", "linux/amd64", "fate.bat"),
    ("windows_arm64", "Windows ARM64", "linux/arm64", "fate.bat"),
)

SOURCE_FILES = (
    # End-user offline audit command and guide, independent of development checks.
    "docs/checkpoint-sources.md", "apps/server/scripts/verify-checkpoints.ts",
    "fate.py", "fate.sh", "fate.bat", "README.md", "CHANGELOG.md", "THIRD_PARTY_NOTICES.md", "docs/releasing.md", "docs/delivery.md", "docs/updating.md", "docs/docker.md", "docs/platform-compatibility.md", "docs/command-gate.md", "config.example.json", ".dockerignore",
    "docker-compose.yml", "docker-compose.all-in-one.yml", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml",
    "apps/server/package.json", "apps/server/tsconfig.json", "apps/server/README.md",
    "web/package.json", "web/package-lock.json", "web/next.config.mjs",
    "web/postcss.config.mjs", "web/tsconfig.json",
    "web/tsconfig.scripts.json", "web/biome.json", "web/components.json", "web/LICENSE",
)

# Only build/runtime scripts belong in a deployable source archive.
SERVER_SCRIPTS = frozenset((
    "build.mjs", "check-release.mjs", "copy-assets.mjs", "prepare-pty.mjs",
    "check-artifact.mjs",
))
EXCLUDED_DIRS = frozenset((
    "__pycache__", "node_modules", "__tests__", "tests", "test", "coverage",
    "test-results", "playwright-report", "isolated-inventory", "__snapshots__",
))


def delivery_file(name):
    """Reject development/generated files without rejecting runtime fixtures."""
    parts = Path(name).parts
    base = parts[-1]
    if any(part in EXCLUDED_DIRS or part.startswith(".") for part in parts):
        return False
    if (Path(base).suffix in (".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".py", ".sh") and
            re.search(r"(?:^|[._-])(?:test|spec|smoke)(?:[._-]|$)", base)):
        return False
    return not (base in ("AGENTS.md", "Thumbs.db", "Desktop.ini", "check_delivery.py") or
                base.startswith(("verify-", "review-", "long-chain-")) or ".log." in base or
                base.endswith((".pyc", ".tsbuildinfo", ".log", ".tmp", ".temp", ".bak", ".swp", "~")))
SOURCE_DIRS = (
    "packaging", "patches", "skills", "apps/server/src", "apps/server/scripts",
    "web/src", "web/scripts", "web/public", "web/media",
)


def regular_files(directory):
    for entry in sorted(directory.iterdir()):
        if not delivery_file(entry.name):
            continue
        info = entry.lstat()
        if stat.S_ISLNK(info.st_mode) or (
            getattr(info, "st_file_attributes", 0) & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0)
        ):
            raise ValueError(f"发布目录包含链接：{entry}")
        if stat.S_ISDIR(info.st_mode):
            yield from regular_files(entry)
        elif stat.S_ISREG(info.st_mode):
            yield entry
        else:
            raise ValueError(f"发布目录包含非普通文件：{entry}")


def checked_file(path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or (
        getattr(info, "st_file_attributes", 0) & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0)
    ):
        raise ValueError(f"发布文件必须是普通文件：{path}")
    return path


def checked_directory(path):
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or (
        getattr(info, "st_file_attributes", 0) & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0)
    ):
        raise ValueError(f"发布目录必须是普通目录：{path}")
    return path


def write_release_file(archive, file, name):
    """Do not inherit Windows checkout line endings or Unix modes from the host."""
    data = file.read_bytes()
    if file.suffix in (".sh", ".bat"):
        data = data.replace(b"\r\n", b"\n")
        if file.suffix == ".bat":
            data = data.replace(b"\n", b"\r\n")
    info = ZipInfo(name)
    info.create_system = 3
    info.compress_type = ZIP_DEFLATED
    info.external_attr = (stat.S_IFREG | (0o755 if file.suffix == ".sh" else 0o644)) << 16
    archive.writestr(info, data)


def package_release(root, target, destination, version=None):
    root = Path(root)
    selected = next((item for item in TARGETS if item[0] == target), None)
    if selected is None:
        raise ValueError(f"不支持的发布目标：{target}")
    _, label, platform, starter = selected
    files = [(checked_file(root / name), name) for name in SOURCE_FILES]
    package_version = json.loads((root / "apps/server/package.json").read_text(encoding="utf-8"))["version"]
    if version is not None and version != package_version:
        raise ValueError(f"发布版本 {version} 与源码版本 {package_version} 不一致")
    files.extend((file, file.relative_to(root).as_posix())
                 for name in SOURCE_DIRS
                 for file in regular_files(checked_directory(root / name))
                 if name != "apps/server/scripts" or file.name in SERVER_SCRIPTS)

    platform_override = f"services:\n  fate:\n    platform: {platform}\n"
    # The menu and CI should deploy the same image unless explicitly overridden.
    platform_override += f"    image: ${{FATE_IMAGE:-ghcr.io/neouks/fate:v{package_version}}}\n"
    readme = (
        f"# Fate · {label}\n\n"
        f"请安装 Python 3.8+，解压后运行 `{starter}`，选择「部署」。\n\n"
        "- 本地部署需要 PostgreSQL 16+，首次启动联网准备 Node.js 和项目依赖。"
        "各平台编译环境见 [平台兼容性](docs/platform-compatibility.md)。\n"
        f"- Docker 部署需要 Docker 和 Compose v2，使用 `{platform}` Linux 容器。"
        "镜像单独拉取，内含 PostgreSQL。离线导入及数据卷管理见 [Docker 部署](docs/docker.md)。\n\n"
        "升级请在原安装目录选择「在线更新」和原部署方式，详见 [更新说明](docs/updating.md)。\n"
    )

    destination = Path(destination)
    destination.mkdir(parents=True, exist_ok=True)
    output = destination / f"{target}.zip"
    descriptor, temporary = tempfile.mkstemp(prefix=".fate-release-", suffix=".tmp", dir=destination)
    os.close(descriptor)
    try:
        with ZipFile(temporary, "w", ZIP_DEFLATED, compresslevel=6) as archive:
            for file, name in files:
                write_release_file(archive, file, name)
            archive.writestr("compose.platform.yaml", platform_override + f"  postgres:\n    platform: {platform}\n")
            archive.writestr("compose.all-in-one.platform.yaml", platform_override)
            archive.writestr("RELEASE.md", readme)
        digest = hashlib.sha256(Path(temporary).read_bytes()).hexdigest()
        os.replace(temporary, output)
        output.with_suffix(".zip.sha256").write_text(f"{digest}  {output.name}\n", encoding="ascii")
        return output
    finally:
        Path(temporary).unlink(missing_ok=True)
