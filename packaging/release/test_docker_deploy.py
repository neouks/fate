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
        self.services = {"fate": {"image": self.image, "platform": "linux/arm64",
                                  "ports": [{"target": 8787, "published": "8787"}]}}
        self.images = {}
        self.volumes = []
        self.up = False
        self.container = None
        self.backup_image = None
        self.fail_start = False
        self.database_touched = False
        self.occupied = {}
        self.fate_starts = 0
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
        elif command[1:3] == ["volume", "ls"]:
            output = "\n".join(self.volumes)
        elif command[1:3] == ["container", "ls"]:
            output = "\n".join(self.occupied)
        elif command[1:3] == ["container", "inspect"]:
            output = json.dumps(self.occupied[command[-1]])
        elif command[1:3] == ["image", "inspect"]:
            actual = self.images.get(command[-1])
            if actual is None:
                return subprocess.CompletedProcess(command, 1, stderr="Error: No such image")
            output = json.dumps([{"Os": "linux", "Architecture": actual}])
        elif command[1:3] == ["image", "tag"]:
            self.backup_image = command[-1]
            output = ""
        elif command[1:3] == ["image", "rm"]:
            self.backup_image = None
            output = ""
        elif command[1] == "inspect":
            current = command[-1]
            output = json.dumps([{
                "Id": current, "Image": "sha256:" + current,
                "State": {"Running": current != "failed", "StartedAt": "2026-12-18T00:00:00Z"},
                "Config": {"Labels": {"io.fate.database-start-marker": "1"}},
                "Mounts": [{"Name": "fixture_fate_data", "Destination": "/data"}],
            }])
        elif command[1] == "cp":
            if not self.database_touched:
                return subprocess.CompletedProcess(command, 1, stderr="Could not find the file /tmp/fate-db-contacted in container")
            output = ""
        elif command[1] == "build":
            raise subprocess.CalledProcessError(1, command)
        elif "config" in command:
            key = "pgdata" if command[command.index("-f") + 1].endswith("docker-compose.yml") else "fate_data"
            output = json.dumps({"name": "fixture", "services": self.services,
                                 "volumes": {key: {"name": f"fixture_{key}"}}})
        elif "ps" in command:
            output = self.container if self.container and command[-1] == "fate" else ""
        elif "stop" in command:
            output = ""
        elif "up" in command:
            self.fate_starts += 1
            if self.fail_start:
                self.fail_start = False
                self.container = "failed"
                raise subprocess.CalledProcessError(1, command)
            if self.backup_image and self.container == "failed":
                self.assertEqual(options["env"]["FATE_IMAGE"], self.backup_image)
                self.container = "old"
            else:
                self.container = "candidate"
            self.up = True
            output = ""
        elif "exec" in command:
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
        (self.root / "docker-compose.yml").touch()
        self.volumes = ["fixture_pgdata"]
        self.images[self.image] = "arm64"
        self.services["postgres"] = {"image": "postgres:16", "environment": {
            "POSTGRES_USER": "fate", "POSTGRES_PASSWORD": "p#ss/@%:", "POSTGRES_DB": "fate"}}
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

    def test_database_mode_is_pinned_and_ignores_password_in_environment(self):
        (self.root / "docker-compose.yml").touch()
        self.images[self.image] = "arm64"
        env = {"FATE_DOCKER_OFFLINE": "1", "POSTGRES_PASSWORD": "unrelated"}
        deploy.deploy(self.root, env=env)
        state = json.loads((self.root / ".env.fate-docker.json").read_text())
        self.assertEqual(state["mode"], "embedded")
        self.volumes = ["fixture_pgdata"]
        self.up = False
        with self.assertRaisesRegex(RuntimeError, "原部署数据卷缺失"):
            deploy.deploy(self.root, env=env)
        self.assertFalse(self.up)
        self.volumes.append("fixture_fate_data")
        deploy.deploy(self.root, env=env)
        self.assertTrue(self.up)

    def test_postgres_credentials_use_uri_components(self):
        env = {"POSTGRES_USER": "x@y", "POSTGRES_PASSWORD": "p#ss/@%:", "POSTGRES_DB": "db/a"}
        config = {"services": {"fate": {}, "postgres": {"environment": env}}}
        dsn, target = deploy.database_target(config, "postgres")
        self.assertEqual(dsn, "postgres://x%40y:p%23ss%2F%40%25%3A@postgres:5432/db%2Fa?sslmode=disable")
        self.assertEqual(target, ["postgres", 5432, "db/a"])

    def test_restores_the_previous_image_only_before_database_access(self):
        self.volumes = ["fixture_fate_data"]
        self.images[self.image] = "arm64"
        self.container = "old"
        self.fail_start = True
        env = {"FATE_DOCKER_OFFLINE": "1"}
        with self.assertRaisesRegex(RuntimeError, "已恢复原镜像与数据卷"):
            deploy.deploy(self.root, env=env)
        self.assertEqual(self.container, "old")
        self.assertIsNone(self.backup_image)

        self.fail_start = True
        self.database_touched = True
        with self.assertRaisesRegex(RuntimeError, "新服务可能已接触数据库"):
            deploy.deploy(self.root, env=env)
        self.assertEqual(self.container, "failed")
        self.assertTrue(self.backup_image)
        self.assertTrue((self.root / ".env.fate-docker.json.pending").is_file())

    def test_detects_container_port_conflict_before_pulling(self):
        self.occupied["unrelated-container"] = {"443/tcp": [{"HostIp": "127.0.0.1", "HostPort": "8787"}]}
        with patch.object(deploy, "pull_image") as pull:
            with self.assertRaisesRegex(RuntimeError, "8787 已由 Docker 容器"):
                deploy.deploy(self.root, env={})
        pull.assert_not_called()
        self.assertFalse(self.up)

    def test_recovers_after_confirmation_write_fails_without_restarting_candidate(self):
        self.images[self.image] = "arm64"
        env = {"FATE_DOCKER_OFFLINE": "1", "FATE_DOCKER_UPDATE": "1", "FATE_IMAGE": self.image}
        with patch.object(deploy, "pin_image", side_effect=OSError("fixture disk write failure")):
            with self.assertRaisesRegex(RuntimeError, "新容器已就绪"):
                deploy.deploy(self.root, env=env)
        marker = self.root / ".env.fate-docker.json.pending"
        self.assertEqual(json.loads(marker.read_text())["phase"], "verified")
        self.volumes = ["fixture_fate_data"]
        deploy.deploy(self.root, env=env)
        self.assertEqual(self.fate_starts, 1)
        self.assertFalse(marker.exists())
        self.assertEqual((self.root / ".env").read_text(), f"FATE_IMAGE={self.image}\n")

    def test_retries_prepared_deployment_with_no_new_container(self):
        self.images[self.image] = "arm64"
        marker = self.root / ".env.fate-docker.json.pending"
        marker.write_text(json.dumps({
            "phase": "prepared", "previous": None,
            "binding": {"mode": "embedded", "project": "fixture", "volume": "fixture_fate_data", "database": None},
        }), encoding="utf-8")
        deploy.deploy(self.root, env={"FATE_DOCKER_OFFLINE": "1"})
        self.assertFalse(marker.exists())
        self.assertTrue(self.up)
