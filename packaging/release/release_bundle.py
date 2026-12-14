"""Create small Docker and source deployment bundles for a target host."""

from datetime import datetime, timezone
import os
import re
from pathlib import Path
import stat
import tempfile
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

TARGETS = (
    ("linux-x64", "Linux x64", "linux/amd64", "start.sh"),
    ("linux-arm64", "Linux ARM64", "linux/arm64", "start.sh"),
    ("darwin-x64", "macOS x64（Docker Desktop）", "linux/amd64", "start.sh"),
    ("darwin-arm64", "macOS ARM64（Docker Desktop）", "linux/arm64", "start.sh"),
    ("win32-x64", "Windows x64（Docker Desktop）", "linux/amd64", "start.bat"),
    ("win32-arm64", "Windows ARM64（Docker Desktop）", "linux/arm64", "start.bat"),
)

SOURCE_FILES = (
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


def package_release(root, target, kind, destination, version=None):
    root = Path(root)
    selected = next((item for item in TARGETS if item[0] == target), None)
    if selected is None:
        raise ValueError(f"不支持的发布目标：{target}")
    if kind not in ("docker", "source"):
        raise ValueError(f"不支持的交付类型：{kind}")
    _, label, platform, starter = selected
    release_dir = root / "packaging" / "release"
    if kind == "docker":
        files = [
            (checked_file(root / "docker-compose.yml"), "docker-compose.yml"),
            (checked_file(root / "docker-compose.all-in-one.yml"), "docker-compose.all-in-one.yml"),
            (checked_file(root / "packaging/docker/deploy.py"), "deploy.py"),
            (checked_file(release_dir / "launch.py"), "launch.py"),
            (checked_file(release_dir / "online_update.py"), "online_update.py"),
            (checked_file(release_dir / starter), starter),
        ]
    else:
        files = [(checked_file(root / name), name) for name in SOURCE_FILES]
        files.extend((file, file.relative_to(root).as_posix())
                     for name in SOURCE_DIRS
                     for file in regular_files(checked_directory(root / name))
                     if name != "apps/server/scripts" or file.name in SERVER_SCRIPTS)

    platform_override = (
        "services:\n"
        "  fate:\n"
        f"    platform: {platform}\n"
        "  postgres:\n"
        f"    platform: {platform}\n"
    )
    docker_readme = (
        f"# Fate Docker Release：{label}\n\n"
        "单个镜像内含 Fate 前后端、运行依赖、内置 Skill、Chromium、浏览器 MCP、默认字典和 PostgreSQL 16。"
        "只需 Docker Compose v2、Python 3.8+ 和镜像仓库访问，不需要自行安装数据库。\n\n"
        f"运行 `{starter}` 自动拉取 `{platform}` 镜像并等待服务就绪，"
        "默认访问 `http://127.0.0.1:8787/`，首次访问设置登录密码和模型。\n\n"
        "数据、数据库密码和 Skill 存放在持久卷 `fate_data`，重建容器仍会保留。"
        "启动前可在 `.env` 设置 `FATE_IMAGE`、`FATE_PORT`、`FATE_BIND`。"
        "默认镜像为 `ghcr.io/neouks/fate:latest`，需要仓库已公开发布；"
        "离线部署先用 `docker load -i 镜像.tar.gz` 导入，再设置对应的 `FATE_IMAGE`。\n\n"
        "旧安装若已有数据库密码配置和数据库卷，启动器继续使用原有双容器配置，"
        "不会自动切换到新数据库。升级保留数据卷，不要执行 `down -v`。\n"
    )
    source_readme = (
        f"# Fate 源码 Release：{label}\n\n"
        "这是可在目标机器本地构建和运行的最小源码包，含构建所需源码、锁文件、"
        "补丁、配置模板、部署脚本与 skills；不含 node_modules、构建缓存、数据库或密钥。\n\n"
        "需要 Python 3.8+、PostgreSQL 16+，首次启动需联网安装 Node.js 与项目依赖。"
        "Windows 的 PI 原生 Bash 工具需要 Git for Windows；Linux 首次安装 node-pty 需要 Python、make 和 C++ 编译器，浏览器需要系统共享库。详见 docs/platform-compatibility.md。"
        "Linux/macOS 运行 `./fate.sh`，Windows 运行 `fate.bat`，再选择部署和本地部署。"
        "也可选择 Docker 部署；Docker Compose 将使用包内固定的平台配置。\n\n"
        f"交付目标：`{target}`；Docker 镜像平台：`{platform}`。源码本身可跨架构，"
        "本地依赖在目标机器安装。发布步骤不编译二进制。\n"
    )

    destination = Path(destination)
    destination.mkdir(parents=True, exist_ok=True)
    timestamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    output = destination / (f"fate-{kind}-{target}.zip" if version else
                            f"fate-{kind}-{target}-{timestamp}.zip")
    descriptor, temporary = tempfile.mkstemp(prefix=".fate-release-", suffix=".tmp", dir=destination)
    os.close(descriptor)
    try:
        with ZipFile(temporary, "w", ZIP_DEFLATED, compresslevel=6) as archive:
            for file, name in files:
                write_release_file(archive, file, name)
            archive.writestr("compose.platform.yaml", platform_override)
            archive.writestr("compose.all-in-one.platform.yaml", f"services:\n  fate:\n    platform: {platform}\n")
            archive.writestr("RELEASE.md" if kind == "source" else "README.md",
                             source_readme if kind == "source" else docker_readme)
        os.replace(temporary, output)
        return output
    finally:
        Path(temporary).unlink(missing_ok=True)
