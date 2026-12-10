"""Create small Docker and source deployment bundles for a target host."""

from datetime import datetime, timezone
import os
from pathlib import Path
import stat
import tempfile
from zipfile import ZIP_DEFLATED, ZipFile

TARGETS = (
    ("linux-x64", "Linux x64", "linux/amd64", "start.sh"),
    ("linux-arm64", "Linux ARM64", "linux/arm64", "start.sh"),
    ("darwin-x64", "macOS x64（Docker Desktop）", "linux/amd64", "start.sh"),
    ("darwin-arm64", "macOS ARM64（Docker Desktop）", "linux/arm64", "start.sh"),
    ("win32-x64", "Windows x64（Docker Desktop）", "linux/amd64", "start.bat"),
    ("win32-arm64", "Windows ARM64（Docker Desktop）", "linux/arm64", "start.bat"),
)

SOURCE_FILES = (
    "fate.py", "fate.sh", "fate.bat", "README.md", "CHANGELOG.md", "docs/releasing.md", "config.example.json",
    "docker-compose.yml", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml",
    "apps/server/package.json", "apps/server/tsconfig.json",
    "web/package.json", "web/package-lock.json", "web/next.config.mjs",
    "web/next-env.d.ts", "web/postcss.config.mjs", "web/tsconfig.json",
    "web/tsconfig.scripts.json", "web/biome.json", "web/components.json", "web/LICENSE",
)
SOURCE_DIRS = (
    "packaging", "patches", "skills", "apps/server/src", "apps/server/scripts",
    "web/src", "web/scripts", "web/public", "web/media",
)


def regular_files(directory):
    for entry in sorted(directory.iterdir()):
        info = entry.lstat()
        if stat.S_ISLNK(info.st_mode) or (
            getattr(info, "st_file_attributes", 0) & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0)
        ):
            raise ValueError(f"发布目录包含链接：{entry}")
        if (entry.name.startswith(".") or entry.name == "__pycache__" or
                entry.name.endswith((".pyc", ".tsbuildinfo", ".test.ts", ".test.tsx",
                                     ".spec.ts", ".spec.tsx", ".test.mjs", ".spec.mjs"))):
            continue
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


def package_release(root, target, kind, destination):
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
            (checked_file(release_dir / "launch.py"), "launch.py"),
            (checked_file(release_dir / starter), starter),
        ]
        files.extend((file, file.relative_to(root).as_posix())
                     for file in regular_files(checked_directory(root / "skills")))
    else:
        files = [(checked_file(root / name), name) for name in SOURCE_FILES]
        files.extend((file, file.relative_to(root).as_posix())
                     for name in SOURCE_DIRS
                     for file in regular_files(checked_directory(root / name)))

    platform_override = (
        "services:\n"
        "  fate:\n"
        f"    platform: {platform}\n"
        "  postgres:\n"
        f"    platform: {platform}\n"
    )
    docker_readme = (
        f"# Fate Docker Release：{label}\n\n"
        "这是最小 Docker 部署包。应用和数据库镜像在启动时拉取；包内不含源码、"
        "构建依赖或数据库数据，也不执行二进制编译。\n\n"
        f"目标镜像平台：`{platform}`。需要 Docker Compose v2、Python 3.8+ 和镜像仓库访问。\n\n"
        f"解压后运行 `{starter}`。脚本首次启动会在本地 `.env` 创建随机数据库密码，"
        "拉取镜像并启动服务。默认访问 `http://127.0.0.1:8787/`。\n\n"
        "如需指定镜像版本、端口或监听地址，启动前在 `.env` 中设置 "
        "`FATE_IMAGE`、`FATE_PORT` 或 `FATE_BIND`。默认镜像为 "
        "`ghcr.io/neouks/fate:latest`；该镜像可能与当前工作区源码版本不同，"
        "正式交付时应指定已发布的对应镜像标签。发布包不上传 GitHub Release。\n"
    )
    source_readme = (
        f"# Fate 源码 Release：{label}\n\n"
        "这是可在目标机器本地构建和运行的最小源码包，含构建所需源码、锁文件、"
        "补丁、配置模板、部署脚本与 skills；不含 node_modules、构建缓存、数据库或密钥。\n\n"
        "需要 Python 3.8+、PostgreSQL 16+，首次启动需联网安装 Node.js 与项目依赖。"
        "Linux/macOS 运行 `./fate.sh`，Windows 运行 `fate.bat`，再选择部署和本地部署。"
        "也可选择 Docker 部署；Docker Compose 将使用包内固定的平台配置。\n\n"
        f"交付目标：`{target}`；Docker 镜像平台：`{platform}`。源码本身可跨架构，"
        "本地依赖在目标机器安装。发布步骤不编译二进制。\n"
    )

    destination = Path(destination)
    destination.mkdir(parents=True, exist_ok=True)
    timestamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    output = destination / f"fate-{kind}-{target}-{timestamp}.zip"
    descriptor, temporary = tempfile.mkstemp(prefix=".fate-release-", suffix=".tmp", dir=destination)
    os.close(descriptor)
    try:
        with ZipFile(temporary, "w", ZIP_DEFLATED, compresslevel=6) as archive:
            for file, name in files:
                archive.write(file, name)
            archive.writestr("compose.platform.yaml", platform_override)
            archive.writestr("RELEASE.md" if kind == "source" else "README.md",
                             source_readme if kind == "source" else docker_readme)
        os.replace(temporary, output)
        return output
    finally:
        Path(temporary).unlink(missing_ok=True)
