"""Interactive native/Docker builds and release ZIPs."""

import os
from pathlib import Path
import secrets
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parent
sys.dont_write_bytecode = True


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


def main():
    if len(sys.argv) > 1:
        raise ValueError("请直接运行 fate.sh 或 fate.bat，通过菜单选择，无需命令行参数。")
    print("Fate 编译与打包")
    mode = choose("部署方式", [("本地部署", "local"), ("Docker 部署", "docker")])
    action = choose("操作", [("仅编译", "build"), ("仅打包 release", "release")])
    env = os.environ.copy()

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
        sys.path.insert(0, str(ROOT / "packaging" / "native"))
        from executable import ensure_build_node

        node = ensure_build_node(ROOT / "artifacts" / "node-runtime", env)
        env["FATE_ROOT"] = str(ROOT)
        launcher = ROOT / "packaging/native/launcher.mjs"
        run(node, launcher, "build")
        return

    if not shutil.which("docker"):
        raise ValueError("请先安装 Docker 和 Compose v2。")
    compose = ("docker", "compose", "--project-directory", ROOT, "-f", ROOT / "docker-compose.yml")
    run(*compose, "version")
    # Compose interpolates the database password even when only building.
    env.setdefault("POSTGRES_PASSWORD", secrets.token_hex(24))
    run(*compose, "build", "fate")


if __name__ == "__main__":
    try:
        main()
    except EOFError:
        print("\n已退出。")
    except KeyboardInterrupt:
        sys.exit(130)
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        print(f"执行失败：{error}", file=sys.stderr)
        sys.exit(error.returncode if isinstance(error, subprocess.CalledProcessError) else 1)
