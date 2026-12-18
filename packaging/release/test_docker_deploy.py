"""Exercise image preparation without changing the local Docker installation."""

from contextlib import redirect_stderr, redirect_stdout
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "docker"))
import deploy


class DockerDeployTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        (self.root / "docker-compose.all-in-one.yml").touch()
        self.image = "ghcr.io/neouks/fate:v0.18.2"
        self.services = {"fate": {"image": self.image, "platform": "linux/arm64"}}
        self.images = {}
        self.up = False
        patches = (
            patch.object(deploy.subprocess, "run", side_effect=self.docker),
            patch.object(deploy.time, "sleep"),
            redirect_stdout(io.StringIO()),
        )
        for context in patches:
            context.__enter__()
            self.addCleanup(context.__exit__, None, None, None)

    def docker(self, command, **options):
        if command[1] == "info":
            output = json.dumps({"OSType": "linux", "Architecture": "aarch64"})
        elif command[1:3] == ["image", "inspect"]:
            actual = self.images.get(command[-1])
            if actual is None:
                return subprocess.CompletedProcess(command, 1, stderr="Error: No such image")
            output = json.dumps([{"Os": "linux", "Architecture": actual}])
        elif command[1] == "build":
            raise subprocess.CalledProcessError(1, command)
        elif command[-1] == "version":
            output = "Docker Compose"
        elif "config" in command:
            output = json.dumps({"services": self.services})
        elif "up" in command:
            self.up = True
            output = ""
        elif "port" in command:
            output = "127.0.0.1:8787"
        else:
            self.fail(f"Unexpected Docker operation: {command}")
        return subprocess.CompletedProcess(command, 0, output, "")

    def test_slow_pull_can_wait_until_docker_exits(self):
        def completed_pull():
            self.images[self.image] = "arm64"
            return 0

        with patch.object(deploy.subprocess, "Popen") as start, redirect_stderr(io.StringIO()) as output:
            process = start.return_value.__enter__.return_value
            process.stdout = ["Downloading layer\n", "Pull complete\n"]
            # A pull that outlives the former timeout relies on a blocking wait.
            process.wait.side_effect = completed_pull
            deploy.deploy(self.root, env={})
            process.wait.assert_called_once_with()
            self.assertEqual(start.call_args.args[0][-2:], ["pull", "fate"])
        self.assertIn("Pull complete", output.getvalue())
        self.assertTrue(self.up)

    def test_failed_pull_preserves_docker_output(self):
        error = "failed to copy: read tcp: connection reset by peer"
        command = [sys.executable, "-c", f"import sys; print({error!r}, file=sys.stderr); sys.exit(1)"]
        with redirect_stderr(io.StringIO()) as output:
            self.assertEqual(deploy.pull_image(command, self.root, os.environ), f"Docker 退出码 1。\n{error}")
        self.assertIn(error, output.getvalue())

    def test_failed_pull_reuses_matching_local_image(self):
        self.images[self.image] = "arm64"
        with patch.object(deploy, "pull_image", return_value="connection reset") as pull:
            deploy.deploy(self.root, env={})
        self.assertEqual(pull.call_count, 2)
        self.assertTrue(self.up)

    def test_second_service_failure_prevents_container_replacement(self):
        self.images[self.image] = "arm64"
        self.services["postgres"] = {"image": "postgres:16"}
        with patch.object(deploy, "pull_image", side_effect=[None, "denied", "denied"]):
            with self.assertRaisesRegex(RuntimeError, r"(?s)postgres.*denied.*当前容器和数据卷尚未替换"):
                deploy.deploy(self.root, env={})
        self.assertFalse(self.up)

    def test_failed_source_build_keeps_the_pull_diagnostic(self):
        with patch.object(deploy, "pull_image", return_value="connection reset"), \
                patch.object(deploy, "can_build_image", return_value=True):
            with self.assertRaisesRegex(RuntimeError, r"(?s)connection reset.*源码构建失败"):
                deploy.deploy(self.root, env={})
        self.assertFalse(self.up)

    def test_offline_reports_actual_platform_mismatch_without_pulling(self):
        self.images[self.image] = "amd64"
        with patch.object(deploy, "pull_image") as pull:
            with self.assertRaisesRegex(RuntimeError, r"本地镜像的平台是 linux/amd64，部署要求 linux/arm64"):
                deploy.deploy(self.root, env={"FATE_DOCKER_OFFLINE": "1"})
        pull.assert_not_called()
        self.assertFalse(self.up)
