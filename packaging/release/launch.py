"""Start a packaged Fate release with Docker Compose."""

import os
from pathlib import Path
import secrets
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parent


def ensure_password():
    dotenv = ROOT / ".env"
    try:
        with os.fdopen(os.open(dotenv, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf-8") as file:
            file.write(f"POSTGRES_PASSWORD={secrets.token_hex(24)}\n")
        print("已创建 .env 并保存随机数据库密码。", flush=True)
    except FileExistsError:
        lines = dotenv.read_text(encoding="utf-8-sig").splitlines()
        if not any(line.startswith("POSTGRES_PASSWORD=") and line.partition("=")[2].strip() for line in lines):
            raise ValueError(".env 缺少 POSTGRES_PASSWORD，请配置后重试。")


def main():
    if not shutil.which("docker"):
        raise ValueError("请先安装 Docker 和 Compose v2。")
    compose = ["docker", "compose", "--project-directory", str(ROOT),
               "-f", str(ROOT / "docker-compose.yml"),
               "-f", str(ROOT / "compose.platform.yaml")]

    def run(*args, **kwargs):
        return subprocess.run([*compose, *args], cwd=ROOT, check=True, **kwargs)

    run("version")
    ensure_password()
    run("config", "--quiet")
    print("正在拉取 Fate 和 PostgreSQL 镜像…", flush=True)
    run("pull")
    run("up", "--no-build", "-d", "--wait")
    endpoint = run("port", "fate", "8787", capture_output=True, text=True).stdout.strip()
    print(f"Fate 已启动：http://{endpoint}/")


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(130)
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        print(f"执行失败：{error}", file=sys.stderr)
        sys.exit(error.returncode if isinstance(error, subprocess.CalledProcessError) else 1)
