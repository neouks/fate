"""Interactive native/Docker builds, service startup and release ZIPs."""

import os
from pathlib import Path
import secrets
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / "packaging/native"))
sys.dont_write_bytecode = True
from database import configure_database


def choose(title, options):
    print(f"\n{title}")
    for index, (label, _) in enumerate(options, 1):
        print(f"  {index}. {label}")
    print("  0. 退出")
    while True:
        value = input("请选择 [默认 1]：").strip() or "1"
        if value == "0":
            sys.exit(0)
        if value.isascii() and value.isdigit() and 1 <= int(value) <= len(options):
            return options[int(value) - 1][1]
        print("请输入菜单中的编号。")


def ask_port():
    while True:
        value = input("页面访问端口 [默认 8787]：").strip() or "8787"
        if value.isascii() and value.isdigit() and 1 <= int(value) <= 65535:
            return str(int(value))
        print("端口须为 1～65535 的整数。")


def main():
    if len(sys.argv) > 1:
        raise ValueError("请直接运行 fate.sh 或 fate.bat，通过菜单选择，无需命令行参数。")
    print("Fate 编译与运行")
    mode = choose("部署方式", [("本地部署", "local"), ("Docker 部署", "docker")])
    action = choose("操作", [("编译并运行服务", "run"), ("仅编译", "build"), ("仅打包 release", "release")])
    env = os.environ.copy()
    if action == "run":
        env["FATE_PORT"] = ask_port()
        env["FATE_BIND"] = choose("访问范围", [("仅本机", "127.0.0.1"), ("允许其他设备访问", "0.0.0.0")])

    def run(*command):
        subprocess.run([str(part) for part in command], cwd=ROOT, env=env, check=True)

    if action == "release":
        package = "native" if mode == "local" else "full"
        if mode == "local":
            print("可执行包内置运行时；Linux 通过 Docker 构建，Windows/macOS 需在对应系统打包。")
            target = choose("目标平台与架构", [("Linux x64 可执行包", "linux-x64"), ("Linux ARM64 可执行包", "linux-arm64"),
                ("macOS Apple Silicon", "darwin-arm64"), ("macOS Intel", "darwin-x64"),
                ("Windows x64", "win32-x64"), ("Windows ARM64", "win32-arm64")])
            target_args = ("--target", target)
        else:
            target = choose("目标架构（Linux 容器）", [("x64 / AMD64", "amd64"), ("ARM64", "arm64")])
            target_args = ("--platform", f"linux/{target}")
        output = Path("artifacts") / f"fate-{package}-{target}.zip"
        print(f"将生成目标运行包：{output}", flush=True)
        run(sys.executable, ROOT / "packaging" / package / "build.py", "--source", ROOT,
            "--output", output, *target_args)
        return

    if mode == "local":
        node = shutil.which("node")
        if not node:
            raise ValueError("请先安装 Node.js 22.19+（含 npm）。")
        env["FATE_ROOT"] = str(ROOT)
        launcher = ROOT / "packaging/native/launcher.mjs"
        if action == "run":
            env = configure_database(ROOT, env)
            os.execve(node, [node, str(launcher), "run"], env)
        run(node, launcher, "build")
        return

    if not shutil.which("docker"):
        raise ValueError("请先安装 Docker 和 Compose v2。")
    compose = ("docker", "compose", "--project-directory", ROOT, "-f", ROOT / "docker-compose.yml")
    run(*compose, "version")
    if action == "build":
        # Compose interpolates the database password even when only building.
        env.setdefault("POSTGRES_PASSWORD", secrets.token_hex(24))
        run(*compose, "build", "series")
    else:
        dotenv = ROOT / ".env"
        if not dotenv.exists() and not env.get("POSTGRES_PASSWORD"):
            with dotenv.open("x", encoding="utf-8") as target:
                os.chmod(dotenv, 0o600)
                target.write(f"POSTGRES_PASSWORD={secrets.token_hex(24)}\n")
            print("已生成 .env 和随机数据库密码。", flush=True)
        run(*compose, "pull", "postgres")
        run(*compose, "build", "--pull", "series")
        run(*compose, "up", "-d", "--wait")
        print("Fate 页面访问地址：", flush=True)
        run(*compose, "port", "series", "8787")


if __name__ == "__main__":
    try:
        main()
    except EOFError:
        print("\n已退出。")
    except KeyboardInterrupt:
        sys.exit(130)
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        print(f"执行失败：{error}", file=sys.stderr)
        sys.exit(error.returncode if isinstance(error, subprocess.CalledProcessError) else 1)
