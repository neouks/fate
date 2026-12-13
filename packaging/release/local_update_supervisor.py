"""Finish a local update after the running server has shut down."""

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

from online_update import (build_source, download_source, host_target,
                           install_source, latest_release, version_tuple)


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


def wait_for_shutdown(home, pid):
    lock = home / ".local-deployment.lock"
    deadline = time.monotonic() + 180
    while time.monotonic() < deadline:
        alive = True
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            alive = False
        if not alive and not lock.exists():
            return
        time.sleep(0.5)
    raise RuntimeError("服务未能在 3 分钟内停止，更新已取消")


def wait_for_health(host, port, version, process):
    import urllib.request
    deadline = time.monotonic() + 180
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError("更新后的服务提前退出，请查看更新日志")
        try:
            with urllib.request.urlopen(f"http://{host}:{port}/api/health", timeout=2) as response:
                health = json.load(response)
            if health.get("status") == "ok" and health.get("version") == version:
                return
        except (OSError, ValueError):
            pass
        time.sleep(1)
    raise RuntimeError("新版本未在 3 分钟内就绪，请查看更新日志")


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
    stopped = False
    service = None
    target = None
    try:
        write_status(status, args.job, "preparing", "正在检查更新并准备交付文件")
        tag = latest_release()
        target = tag[1:]
        if version_tuple(target) <= version_tuple(args.current):
            raise RuntimeError("当前服务已经是最新正式版本")
        with tempfile.TemporaryDirectory(prefix="fate-web-update-") as folder:
            if (root / ".git").exists():
                if run("git", "status", "--porcelain", cwd=root):
                    raise RuntimeError("Git 工作区有未提交改动，无法自动更新")
                if run("git", "branch", "--show-current", cwd=root) != "main":
                    raise RuntimeError("仅支持从 main 分支自动更新 Git 部署")
                run("git", "fetch", "origin", "main", f"refs/tags/{tag}:refs/tags/{tag}", cwd=root)
                run("git", "merge-base", "--is-ancestor", "HEAD", tag, cwd=root)
                run("git", "merge-base", "--is-ancestor", tag, "origin/main", cwd=root)
                release_version = json.loads(run("git", "show", f"{tag}:apps/server/package.json", cwd=root))["version"]
                if release_version != target:
                    raise RuntimeError("发布标签和后端版本不一致")
                archive = None
            else:
                current = json.loads((root / "apps/server/package.json").read_text(encoding="utf-8"))["version"]
                previous = root.with_name(f"{root.name}.previous-v{current}")
                if previous.exists():
                    raise RuntimeError(f"旧版本备份已存在，请先检查：{previous}")
                archive = download_source(tag, host_target(), folder)
            write_status(status, args.job, "ready", "交付文件已准备，正在平滑停止服务", target)
            wait_for_shutdown(home, args.parent)
            stopped = True
            write_status(status, args.job, "installing", "正在更新源码并构建", target)
            if archive is None:
                run("git", "merge", "--ff-only", tag, cwd=root)
                build_source(root, home)
            else:
                install_source(root, home, archive, target, build_source)
        write_status(status, args.job, "starting", "正在启动新版本", target)
        env = os.environ.copy()
        env["FATE_HOME"] = str(home)
        env["FATE_ROOT"] = str(root)
        env.pop("FATE_VERSION", None)
        env.pop("SERIES_VERSION", None)
        logs = home / "logs"
        logs.mkdir(parents=True, exist_ok=True)
        with (logs / f"update-{args.job}-service.log").open("ab") as output:
            options = ({"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.DETACHED_PROCESS}
                       if os.name == "nt" else {"start_new_session": True})
            service = subprocess.Popen([args.node, str(root / "packaging/local/launcher.mjs"), "run"],
                                       cwd=root, env=env, stdin=subprocess.DEVNULL,
                                       stdout=output, stderr=subprocess.STDOUT, **options)
        wait_for_health(args.host, args.port, target, service)
        write_status(status, args.job, "completed", f"已更新到 v{target}", target)
    except Exception as error:
        write_status(status, args.job, "failed", str(error), target)
        if stopped and (service is None or service.poll() is not None):
            # A failed build keeps the previous atomic build available. Try to restore service.
            env = {**os.environ, "FATE_HOME": str(home), "FATE_ROOT": str(root)}
            with (home / "logs" / f"update-{args.job}-service.log").open("ab") as output:
                options = ({"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.DETACHED_PROCESS}
                           if os.name == "nt" else {"start_new_session": True})
                subprocess.Popen([args.node, str(root / "packaging/local/launcher.mjs"), "run"],
                                 cwd=root, env=env, stdin=subprocess.DEVNULL,
                                 stdout=output, stderr=subprocess.STDOUT, **options)
        print(f"更新失败：{error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
