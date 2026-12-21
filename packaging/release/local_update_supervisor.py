"""Finish a local update after the running server has shut down."""

import argparse
from contextlib import contextmanager, ExitStack
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
from uuid import uuid4

from online_update import (activate_source, assert_stopped, build_source, download_source, extract_source, host_target,
                           latest_release, process_alive, source_backup_path, UnsafeRollback, version_tuple)


STARTUP_GUARDS = ("FATE_UPDATE_DB_MARKER", "FATE_UPDATE_READY_FILE", "FATE_UPDATE_STOP_FILE")


def run(*args, cwd):
    result = subprocess.run(args, cwd=cwd, capture_output=True, text=True)
    if result.returncode:
        detail = (result.stderr or result.stdout).strip()[-500:]
        raise RuntimeError(f"{args[0]} {args[1]} 失败：{detail or result.returncode}")
    return result.stdout.strip()


def write_status(file, job, phase, message, version=None):
    payload = {"jobId": job, "phase": phase, "message": message,
               "version": version, "updatedAt": int(time.time())}
    staged = file.with_name(file.name + ".tmp")
    staged.write_text(json.dumps(payload, ensure_ascii=False) + "\n", encoding="utf-8")
    staged.replace(file)


def wait_for_shutdown(pid):
    deadline = time.monotonic() + 180
    while time.monotonic() < deadline:
        if not process_alive(pid):
            return
        time.sleep(0.5)
    raise RuntimeError("服务未能在 3 分钟内停止，更新已取消")


def wait_for_health(host, port, version, process, ready=None):
    import urllib.request
    direct = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    address = f"[{host}]" if ":" in host else host
    deadline = time.monotonic() + 180
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError("更新后的服务提前退出，请查看更新日志")
        try:
            if ready is not None and ready.read_text(encoding="utf-8") != str(process.pid):
                raise ValueError("候选服务还未记录就绪状态")
            with direct.open(f"http://{address}:{port}/api/health", timeout=2) as response:
                health = json.load(response)
                if health.get("status") == "ok" and health.get("version") == version:
                    return
        except (OSError, ValueError):
            pass
        time.sleep(1)
    raise RuntimeError("新版本未在 3 分钟内就绪，请查看更新日志")


@contextmanager
def activate_git(root, tag, original):
    if run("git", "status", "--porcelain", cwd=root) or run("git", "rev-parse", "HEAD", cwd=root) != original:
        raise RuntimeError("准备更新期间 Git 工作区发生变化")
    run("git", "merge", "--ff-only", tag, cwd=root)
    try:
        yield
    except UnsafeRollback:
        raise
    except BaseException:
        try:
            if run("git", "rev-parse", "HEAD", cwd=root) != run("git", "rev-parse", tag + "^{commit}", cwd=root):
                raise RuntimeError("更新期间 Git 分支已变化")
            run("git", "reset", "--keep", original, cwd=root)
        except (OSError, RuntimeError, subprocess.SubprocessError) as error:
            raise UnsafeRollback(f"未能恢复原 Git 源码，服务保持停止：{error}") from error
        raise


def launcher_env(root, home, environment=None):
    env = {**(os.environ if environment is None else environment), "FATE_HOME": str(home), "FATE_ROOT": str(root)}
    for key in ("FATE_VERSION", "SERIES_VERSION", "FATE_UPDATE_TRANSACTION",
                "FATE_UPDATE_STOP_FILE", "FATE_UPDATE_DB_MARKER", "FATE_UPDATE_READY_FILE"):
        env.pop(key, None)
    return env


def launch_service(root, env, node, log):
    with log.open("ab") as output:
        options = ({"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.CREATE_NO_WINDOW}
                   if os.name == "nt" else {"start_new_session": True})
        return subprocess.Popen([node, str(root / "packaging/local/launcher.mjs"), "run"],
                                cwd=root, env=env, stdin=subprocess.DEVNULL,
                                stdout=output, stderr=subprocess.STDOUT, **options)


def stop_candidate(service, stop_file, db_marker):
    if service.poll() is not None:
        return
    try:
        stop_file.touch()
    except OSError as error:
        raise UnsafeRollback("无法通知候选服务停止，已保留源码和构建备份。") from error
    try:
        service.wait(timeout=15)
    except subprocess.TimeoutExpired:
        if os.name == "nt" and db_marker.exists():
            raise UnsafeRollback("新服务可能正在写入数据库，未能平滑停止，保留原有和候选构建。")
        service.terminate()
        try:
            service.wait(timeout=80)
        except subprocess.TimeoutExpired as error:
            raise UnsafeRollback("新服务仍在运行，暂不切换文件；原有构建备份仍保留。") from error


@contextmanager
def update_lock(home):
    file = home / "runtime" / "local-update.lock"
    file.parent.mkdir(parents=True, exist_ok=True)
    with file.open("a+b") as stream:
        if stream.tell() == 0:
            stream.write(b"\0")
            stream.flush()
        stream.seek(0)
        try:
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as error:
            raise RuntimeError("已有本地在线更新正在进行") from error
        yield


def update_local(root, home, current, node, host, port, notify, stop_old, job=None, environment=None):
    with update_lock(home):
        return _update_local(root, home, current, node, host, port, notify, stop_old, job, environment)


@contextmanager
def update_attempt(home, token):
    folder = home / "runtime" / "update-attempts" / token
    folder.mkdir(mode=0o700, parents=True)
    retain = False
    try:
        yield folder
    except UnsafeRollback as error:
        retain = True
        raise UnsafeRollback(f"{error} 更新检查记录保留在 {folder}") from error
    finally:
        if not retain:
            shutil.rmtree(folder, ignore_errors=True)


def check_update_source(read):
    try:
        read("packaging/local/artifact-transaction.mjs")
        server = read("apps/server/src/index.ts")
    except (OSError, RuntimeError) as error:
        raise RuntimeError("目标版本缺少可回滚更新所需的文件，更新已取消。") from error
    if not all(guard in server for guard in STARTUP_GUARDS):
        raise RuntimeError("目标版本缺少启动确认或平滑停止机制，更新已取消。")


def _update_local(root, home, current, node, host, port, notify, stop_old, job, environment):
    receipt = home / "build" / ".artifact-transaction.json"
    if receipt.exists():
        pending = json.loads(receipt.read_text(encoding="utf-8"))
        if pending.get("token") and pending.get("phase") != "committed":
            raise RuntimeError(f"上一笔本地更新仍待确认，请先核对更新日志和恢复记录：{receipt}")
    tag = latest_release()
    target = tag[1:]
    if version_tuple(target) <= version_tuple(current):
        notify("completed", f"当前版本 v{current} 已无需更新", current)
        return None

    logs = home / "logs"
    logs.mkdir(parents=True, exist_ok=True)
    token = uuid4().hex
    log = logs / f"update-{job or token}-service.log"
    stopped = False
    restart_safe = True
    with update_attempt(home, token) as folder, ExitStack() as preparation:
        db_marker = folder / "database-contacted"
        stop_file = folder / "stop"
        ready_file = folder / "ready"
        if (root / ".git").exists():
            if run("git", "status", "--porcelain", cwd=root):
                raise RuntimeError("Git 工作区有未提交改动，无法自动更新")
            if run("git", "branch", "--show-current", cwd=root) != "main":
                raise RuntimeError("仅支持从 main 分支自动更新 Git 部署")
            original = run("git", "rev-parse", "HEAD", cwd=root)
            run("git", "fetch", "origin", "main", f"refs/tags/{tag}:refs/tags/{tag}", cwd=root)
            run("git", "merge-base", "--is-ancestor", original, tag, cwd=root)
            run("git", "merge-base", "--is-ancestor", tag, "origin/main", cwd=root)
            if json.loads(run("git", "show", f"{tag}:apps/server/package.json", cwd=root))["version"] != target:
                raise RuntimeError("发布标签和后端版本不一致")
            check_update_source(lambda file: run("git", "show", f"{tag}:{file}", cwd=root))
            activation = activate_git(root, tag, original)
        else:
            source_backup_path(root, home, target, environment)
            notify("preparing", "正在下载并校验交付文件", target)
            archive = download_source(tag, host_target(), folder)
            temporary = preparation.enter_context(tempfile.TemporaryDirectory(prefix=".fate-candidate-", dir=root.parent))
            staged = Path(temporary) / "source"
            extract_source(archive, staged, target)
            check_update_source(lambda file: (staged / file).read_text(encoding="utf-8"))
            activation = activate_source(root, home, archive, target, prepared=staged, environment=environment)
        try:
            notify("ready", "交付文件已准备，正在平滑停止服务", target)
            stop_old()
            stopped = True
            with activation:
                notify("installing", "正在构建新版本，保留上一套运行文件", target)
                build_node, env = build_source(root, home, token, environment)
                env = {**env, "FATE_UPDATE_STOP_FILE": str(stop_file), "FATE_UPDATE_DB_MARKER": str(db_marker),
                       "FATE_UPDATE_READY_FILE": str(ready_file)}
                service = None
                try:
                    notify("starting", "正在校验新版本服务", target)
                    entry = root / "apps/server/dist/index.js"
                    compiled = entry.read_text(encoding="utf-8")
                    if not all(guard in compiled for guard in STARTUP_GUARDS):
                        raise RuntimeError("候选版本没有完整的启动确认机制，切换已取消")
                    service = launch_service(root, env, build_node, log)
                    wait_for_health(host, port, target, service, ready_file)
                except BaseException:
                    if service is not None:
                        stop_candidate(service, stop_file, db_marker)
                        restart_safe = not db_marker.exists()
                    try:
                        subprocess.run([build_node, str(root / "packaging/local/launcher.mjs"), "rollback-update"],
                                       cwd=root, env=env, check=True)
                    except (OSError, subprocess.SubprocessError) as error:
                        raise UnsafeRollback("候选已停止，但构建恢复失败，保留源码和构建备份。") from error
                    raise
                # Health has been confirmed. A failed cleanup must never undo
                # source files under an already running service.
                try:
                    subprocess.run([build_node, str(root / "packaging/local/launcher.mjs"), "commit-update"],
                                   cwd=root, env=env, check=True)
                except (OSError, subprocess.SubprocessError) as error:
                    raise UnsafeRollback(f"新服务已就绪，但清理构建备份失败：{error}") from error
        except UnsafeRollback:
            raise
        except Exception as error:
            if stopped and restart_safe:
                try:
                    previous = launch_service(root, launcher_env(root, home, environment), node, log)
                    wait_for_health(host, port, current, previous)
                except (OSError, RuntimeError, subprocess.SubprocessError) as restart_error:
                    raise RuntimeError(f"{error}。已恢复原文件，旧服务未就绪：{restart_error}。日志：{log}") from error
                raise RuntimeError(f"{error}。已恢复原版本 v{current}。") from error
            if stopped:
                raise RuntimeError(f"{error}。已恢复原文件，新服务可能已接触数据库；核对迁移兼容性后再启动旧版本。") from error
            raise
        notify("completed", f"已更新到 v{target}", target)
        return service


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--home", type=Path, required=True)
    parser.add_argument("--job", required=True)
    parser.add_argument("--parent", type=int, required=True)
    parser.add_argument("--current", required=True)
    parser.add_argument("--node", required=True)
    parser.add_argument("--host", required=True)
    parser.add_argument("--port", type=int, required=True)
    args = parser.parse_args()
    root, home = args.root.resolve(), args.home.resolve()
    status = home / "runtime" / "update-status.json"
    target = None
    def notify(phase, message, version):
        nonlocal target
        target = version
        write_status(status, args.job, phase, message, version)
    try:
        write_status(status, args.job, "preparing", "正在检查更新并准备交付文件")
        update_local(root, home, args.current, args.node, args.host, args.port, notify,
                     lambda: wait_for_shutdown(args.parent), args.job)
    except Exception as error:
        write_status(status, args.job, "failed", str(error), target)
        print(f"更新失败：{error}", file=sys.stderr)
        return 1
    return 0


def update_from_cli(root, home, env):
    from node_runtime import ensure_node, user_cache_dir
    config_file = root / env.get("FATE_CONFIG", str(home / "config.json"))
    config = json.loads(config_file.read_text(encoding="utf-8-sig")) if config_file.exists() else {}
    server = config.get("server") or {}
    host = env.get("FATE_BIND") or server.get("host") or "127.0.0.1"
    if host in ("0.0.0.0", "::"):
        host = "127.0.0.1"
    port = int(env.get("FATE_PORT") or server.get("port") or 8787)
    version = json.loads((root / "apps/server/package.json").read_text(encoding="utf-8"))["version"]
    node = ensure_node(user_cache_dir(env) / "node-runtime", env)
    service = update_local(root, home, version, node, host, port,
                           lambda _phase, message, _version: print(message, flush=True),
                           lambda: assert_stopped(home), environment=env)
    if service is not None:
        address = f"[{host}]" if ":" in host else host
        print(f"服务已就绪 http://{address}:{port}/", flush=True)


if __name__ == "__main__":
    sys.exit(main())
