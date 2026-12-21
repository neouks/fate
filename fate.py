"""Open the Fate deployment and release menu."""

from datetime import datetime, timezone
import argparse
import os
from pathlib import Path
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
    operation = mode = None
    automated = len(sys.argv) > 1
    env = os.environ.copy()
    original_dir = Path(env.pop("FATE_LAUNCH_CWD", os.getcwd()))
    for name in ("FATE_HOME", "FATE_CACHE_DIR"):
        if env.get(name):
            env[name] = str((original_dir / Path(env[name]).expanduser()).resolve())
    if automated:
        parser = argparse.ArgumentParser(description="部署或更新 Fate，省略参数可打开交互菜单")
        parser.add_argument("operation", choices=("deploy", "update"))
        parser.add_argument("--mode", choices=("local", "docker"), required=True)
        parser.add_argument("--home", type=Path, help="独立的运行配置目录，默认使用系统用户配置目录")
        parser.add_argument("--offline", action="store_true", help="Docker 部署时仅使用本机镜像")
        parser.add_argument("--rebuild", action="store_true", help="本地部署时强制重装依赖并构建")
        args = parser.parse_args()
        operation = "online_update" if args.operation == "update" else "deploy"
        mode = args.mode
        if args.offline and mode != "docker":
            parser.error("--offline 仅适用于 Docker")
        if args.rebuild and (mode != "local" or operation != "deploy"):
            parser.error("--rebuild 仅适用于本地 deploy")
        if args.home:
            env["FATE_HOME"] = str((original_dir / args.home.expanduser()).resolve())
        if args.offline:
            env["FATE_DOCKER_OFFLINE"] = "1"
    else:
        print("Fate")
        operation = choose("请选择操作", [("部署", "deploy"), ("在线更新", "online_update"),
                                           ("发布 Release", "release")])
    sys.path.insert(0, str(ROOT / "packaging" / "local"))
    from workspace import config_home, prepare_workspace

    home = config_home(env)
    sys.path.insert(0, str(ROOT / "packaging" / "release"))
    if operation == "release":
        from release_bundle import TARGETS, package_release

        target = choose("目标系统与架构", [(label, key) for key, label, _, _ in TARGETS])
        timestamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
        archive = package_release(ROOT, target, home / "artifacts" / "releases" / timestamp)
        print(f"已生成 Release 交付包：{archive}（{archive.stat().st_size / 1048576:.2f} MiB）")
        print(f"SHA-256 校验文件：{archive.name}.sha256")
        print("解压后运行 fate.sh 或 fate.bat，选择本地部署或 Docker 部署。")
        return

    updating = operation == "online_update"
    if mode is None:
        mode = choose("更新部署方式" if updating else "部署方式", [
            ("本地源码部署" if updating else "本地部署", "local"), ("Docker 部署", "docker")])
    if mode == "docker":
        if not shutil.which("docker"):
            raise ValueError("请先安装 Docker 和 Compose v2。")
        sys.path.insert(0, str(ROOT / "packaging" / "docker"))
        from deploy import deploy
        from online_update import docker_config, update_docker

        dotenv = docker_config(ROOT, home, env)
        if updating:
            update_docker(ROOT, dotenv, deploy, env)
        else:
            deploy(ROOT, dotenv, env)
        return

    prepare_workspace(ROOT, env)
    from node_runtime import ensure_node, user_cache_dir
    if updating:
        from local_update_supervisor import update_from_cli
        update_from_cli(ROOT, home, env)
        return

    if not automated:
        from database import configure_database
        env = configure_database(ROOT, env)

    node = ensure_node(user_cache_dir(env) / "node-runtime", env)
    env["FATE_ROOT"] = str(ROOT)
    launcher = ROOT / "packaging/local/launcher.mjs"
    if automated and args.rebuild:
        action = "rebuild"
    elif subprocess.run([node, str(launcher), "check"], cwd=ROOT, env=env, check=False).returncode != 0:
        print("正在检查依赖并编译缺少的部署产物…", flush=True)
        action = "update"
    elif automated:
        action = "run"
    else:
        action = choose("本地服务", [
            ("直接运行服务", "run"),
            ("更新构建并运行（自动复用依赖）", "update"),
            ("重新安装依赖并编译后运行", "rebuild"),
        ])
    if os.name == "nt":
        # The server receives Ctrl+C from the same console and drains its journals.
        with subprocess.Popen([node, str(launcher), action], cwd=ROOT, env=env) as service:
            try:
                code = service.wait()
            except KeyboardInterrupt:
                code = service.wait()
        if code:
            raise subprocess.CalledProcessError(code, service.args)
    else:
        subprocess.run([node, str(launcher), action], cwd=ROOT, env=env, check=True)


if __name__ == "__main__":
    try:
        main()
    except EOFError:
        print("\n已退出。")
    except KeyboardInterrupt:
        sys.exit(130)
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        print(f"执行失败：{error}", file=sys.stderr)
        sys.exit(error.returncode if isinstance(error, subprocess.CalledProcessError) else 1)
