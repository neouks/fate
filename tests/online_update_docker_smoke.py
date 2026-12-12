"""Verify a real Compose upgrade without touching an existing installation."""

import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import uuid
from unittest.mock import patch
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "packaging/docker"))
sys.path.insert(0, str(ROOT / "packaging/release"))
from deploy import deploy
import online_update

OLD_IMAGE = "ghcr.io/neouks/fate:v0.11.2"
NEW_IMAGE = "ghcr.io/neouks/fate:v0.12.0"
TEST_IMAGE = "fate:0.12.0-test"


def docker(*args, **kwargs):
    return subprocess.run(["docker", *args], check=True, text=True, **kwargs)


def health(port):
    with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/health", timeout=15) as response:
        return json.load(response)


def main():
    docker("image", "inspect", OLD_IMAGE, stdout=subprocess.DEVNULL)
    docker("image", "inspect", TEST_IMAGE, stdout=subprocess.DEVNULL)
    docker("tag", TEST_IMAGE, NEW_IMAGE)
    project = "fate-update-check-" + uuid.uuid4().hex[:10]
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    with tempfile.TemporaryDirectory(prefix="fate-update-check-") as folder:
        root = Path(folder)
        shutil.copy2(ROOT / "docker-compose.all-in-one.yml", root)
        dotenv = root / ".env"
        dotenv.write_text(
            f"COMPOSE_PROJECT_NAME={project}\nFATE_BIND=127.0.0.1\n"
            f"FATE_PORT={port}\nFATE_IMAGE={OLD_IMAGE}\n", encoding="utf-8")
        env = dict(os.environ, COMPOSE_PROJECT_NAME=project, FATE_DOCKER_OFFLINE="1")
        env.pop("POSTGRES_PASSWORD", None)
        try:
            deploy(root, dotenv, env)
            assert health(port)["version"] == "0.11.2"
            container = docker("compose", "--project-directory", str(root), "--env-file",
                               str(dotenv), "-f", str(root / "docker-compose.all-in-one.yml"),
                               "ps", "-q", "fate", env=env, capture_output=True).stdout.strip()
            docker("exec", container, "sh", "-c", "printf retained > /data/update-smoke-marker")

            with patch.object(online_update, "latest_release", return_value="v0.12.0"):
                online_update.update_docker(root, dotenv, deploy, env)
            assert health(port)["version"] == "0.12.0"
            assert f"FATE_IMAGE={NEW_IMAGE}" in dotenv.read_text(encoding="utf-8")
            deploy(root, dotenv, env)
            container = docker("compose", "--project-directory", str(root), "--env-file",
                               str(dotenv), "-f", str(root / "docker-compose.all-in-one.yml"),
                               "ps", "-q", "fate", env=env, capture_output=True).stdout.strip()
            marker = docker("exec", container, "cat", "/data/update-smoke-marker",
                            capture_output=True).stdout.strip()
            assert marker == "retained"
            print("通过：旧版到新版的真实 Compose 更新、健康版本、标签持久化和数据卷保留。")
        finally:
            docker("compose", "--project-directory", str(root), "--env-file", str(dotenv),
                   "-f", str(root / "docker-compose.all-in-one.yml"), "down", "--volumes",
                   "--remove-orphans", env=env)


if __name__ == "__main__":
    main()
