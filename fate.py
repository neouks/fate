"""Open the Fate deployment and release menu."""

import os
from pathlib import Path
import secrets
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
DEFAULT_IMAGE = "ghcr.io/neouks/fate:latest"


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


def ensure_postgres_password(env, home):
    if env.get("POSTGRES_PASSWORD"):
        dotenv = home / ".env"
        if not dotenv.exists():
            dotenv.touch(mode=0o600)
        return
    dotenv = home / ".env"
    try:
        with os.fdopen(os.open(dotenv, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf-8") as file:
            file.write(f"POSTGRES_PASSWORD={secrets.token_hex(24)}\n")
        print("已在 .env 保存随机 PostgreSQL 密码。", flush=True)
        return
    except FileExistsError:
        pass

    lines = dotenv.read_text(encoding="utf-8-sig").splitlines(keepends=True)
    entries = [index for index, line in enumerate(lines) if line.strip().startswith("POSTGRES_PASSWORD=")]
    if entries and lines[entries[-1]].partition("=")[2].strip().strip("\"'"):
        return
    value = f"POSTGRES_PASSWORD={secrets.token_hex(24)}\n"
    if entries:
        lines[entries[-1]] = value
    else:
        if lines and not lines[-1].endswith("\n"):
            lines[-1] += "\n"
        lines.append(value)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=home,
                                         prefix=".fate-env-", delete=False) as file:
            temporary = Path(file.name)
            os.chmod(temporary, 0o600)
            file.writelines(lines)
        os.replace(temporary, dotenv)
    finally:
        if temporary:
            temporary.unlink(missing_ok=True)
    print("已在现有 .env 中补充 PostgreSQL 密码。", flush=True)


def main():
    if len(sys.argv) > 1:
        raise ValueError("请直接运行 fate.sh 或 fate.bat，通过菜单选择，无需命令行参数。")
    print("Fate")
    operation = choose("请选择操作", [("部署", "deploy"), ("发布 Release", "release")])
    sys.path.insert(0, str(ROOT / "packaging" / "local"))
    from workspace import prepare_workspace

    env = os.environ.copy()
    home = prepare_workspace(ROOT, env)
    if operation == "release":
        sys.path.insert(0, str(ROOT / "packaging" / "release"))
        from release_bundle import TARGETS, package_release

        target = choose("目标系统与架构", [(label, key) for key, label, _, _ in TARGETS])
        kind = choose("交付类型", [("Docker 交付包", "docker"), ("本地源码构建包", "source")])
        archive = package_release(ROOT, target, kind, home / "artifacts" / "releases")
        print(f"已生成 Release 交付包：{archive}（{archive.stat().st_size / 1048576:.2f} MiB）")
        if kind == "docker":
            print("解压后运行启动脚本，目标机器需安装 Docker 并可访问镜像仓库。")
        else:
            print("解压后运行 fate 脚本，目标机器按需安装 Node.js 和项目依赖。")
        return

    mode = choose("部署方式", [("本地部署", "local"), ("Docker 部署", "docker")])
    def run(*command, **options):
        return subprocess.run([str(part) for part in command], cwd=ROOT, env=env, check=True, **options)

    if mode == "local":
        sys.path.insert(0, str(ROOT / "packaging" / "local"))
        from database import configure_database
        from node_runtime import ensure_node, user_cache_dir

        env = configure_database(ROOT, env)
        node = ensure_node(user_cache_dir(env) / "node-runtime", env,
                           legacy_cache=ROOT / "artifacts" / "node-runtime")
        env["FATE_ROOT"] = str(ROOT)
        launcher = ROOT / "packaging/local/launcher.mjs"
        status = subprocess.run([node, str(launcher), "check"], cwd=ROOT, env=env, check=False)
        if status.returncode == 0:
            action = choose("本地服务", [
                ("直接运行服务", "run"),
                ("更新构建并运行（自动复用依赖）", "update"),
                ("重新安装依赖并编译后运行", "rebuild"),
            ])
        else:
            print("正在检查依赖并编译缺少的部署产物…", flush=True)
            action = "update"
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
            run(node, launcher, action)
        return

    if not shutil.which("docker"):
        raise ValueError("请先安装 Docker 和 Compose v2。")
    env["FATE_DATA_DIR"] = str(home / "data")
    compose = ("docker", "compose", "--project-directory", ROOT, "--env-file", home / ".env", "-f", ROOT / "docker-compose.yml")
    if (ROOT / "compose.platform.yaml").is_file():
        compose += ("-f", ROOT / "compose.platform.yaml")
    ensure_postgres_password(env, home)
    run(*compose, "version")
    run(*compose, "config", "--quiet")
    print("正在拉取 Fate 和 PostgreSQL 镜像…", flush=True)
    try:
        run(*compose, "pull")
    except subprocess.CalledProcessError as error:
        image = env.get("FATE_IMAGE", DEFAULT_IMAGE)
        raise RuntimeError(f"镜像拉取失败（{image}）。请确认镜像已发布且可访问，或设置 FATE_IMAGE。") from error
    run(*compose, "up", "--no-build", "-d", "--wait")
    endpoint = run(*compose, "port", "fate", "8787", capture_output=True, text=True).stdout.strip()
    print(f"Fate 已启动：http://{endpoint}/")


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
