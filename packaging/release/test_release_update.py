"""Offline compatibility checks for Release downloads and Docker updates."""

import hashlib
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from zipfile import ZipFile

import online_update as updater

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "docker"))
import deploy


class ReleaseUpdateTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.folder = Path(temporary.name)
        self.requests = []
        self.files = {}

    def fetch(self, request, timeout):
        name = request.full_url.rsplit("/", 1)[1]
        self.requests.append(name)
        if name not in self.files:
            raise HTTPError(request.full_url, 404, "Not Found", {}, io.BytesIO())
        return io.BytesIO(self.files[name])

    def download(self, target="windows_amd64"):
        return updater.download_source("v1.0.0", target, self.folder, self.fetch)

    def test_host_and_both_release_layouts(self):
        for system, prefix, old in (("Windows", "windows", "win32"), ("Darwin", "darwin", "darwin"),
                                    ("Linux", "linux", "linux")):
            for machine, arch, legacy in (("AMD64", "amd64", "x64"), ("x86_64", "amd64", "x64"),
                                          ("ARM64", "arm64", "arm64"), ("aarch64", "arm64", "arm64")):
                with self.subTest(system=system, machine=machine), patch("platform.system", return_value=system), \
                        patch("platform.machine", return_value=machine):
                    target = updater.host_target()
                    self.assertEqual(target, f"{prefix}_{arch}")
                    new = target + ".zip"
                    previous = f"fate-source-{old}-{legacy}.zip"
                    for name in (new, previous):
                        self.requests.clear()
                        checksum = hashlib.sha256(b"content").hexdigest()
                        self.files = {name: b"content", name + ".sha256": f"{checksum}  {name}\n".encode()}
                        self.assertEqual(self.download(target).name, name)
                        expected = [new + ".sha256"] if name == previous else []
                        self.assertEqual(self.requests, expected + [name + ".sha256", name])

    def test_missing_checksums_never_fall_back_to_unverified_tag(self):
        self.files["v1.0.0"] = b"tag"
        with self.assertRaisesRegex(RuntimeError, "缺少平台交付包的 SHA-256"):
            self.download("win32-x64")
        self.assertEqual(self.requests, ["windows_amd64.zip.sha256", "fate-source-win32-x64.zip.sha256"])

    def test_latest_release_accepts_only_an_official_non_draft_release(self):
        self.files["latest"] = b'{"tag_name":"v1.0.0","draft":false,"prerelease":false}'
        self.assertEqual(updater.latest_release(self.fetch), "v1.0.0")
        self.files["latest"] = b'{"tag_name":"v1.0.0","draft":true,"prerelease":false}'
        with self.assertRaisesRegex(RuntimeError, "没有可用的正式版本"):
            updater.latest_release(self.fetch)

    def test_never_bypass_published_checksum(self):
        name = "windows_amd64.zip"
        for checksum in ("bad", "0" * 64 + "  linux_amd64.zip", "0" * 64 + "  " + name):
            self.files = {name: b"corrupt", name + ".sha256": checksum.encode()}
            with self.assertRaises(RuntimeError):
                self.download()
            self.assertFalse((self.folder / name).exists())
        self.files.pop(name)
        with self.assertRaises(HTTPError) as failure:
            self.download()
        failure.exception.close()
        self.assertEqual(set(self.requests), {name, name + ".sha256"})

    def test_source_install_and_rollback(self):
        root, home = self.folder / "install", self.folder / "home"
        current = root / "apps/server/package.json"
        current.parent.mkdir(parents=True)
        current.write_text('{"version":"0.9.0"}')
        archive = self.folder / "windows_amd64.zip"
        with ZipFile(archive, "w") as bundle:
            for file in ("apps/server/package.json", "web/package.json"):
                bundle.writestr(file, '{"version":"1.0.0"}')
            bundle.writestr("packaging/local/launcher.mjs", "")
        def fail(*args):
            raise RuntimeError("build failed")
        with self.assertRaisesRegex(RuntimeError, "build failed"):
            updater.install_source(root, home, archive, "1.0.0", fail)
        self.assertEqual(json.loads(current.read_text())["version"], "0.9.0")
        self.assertTrue(updater.install_source(root, home, archive, "1.0.0", lambda *_: None))
        self.assertEqual(json.loads(current.read_text())["version"], "1.0.0")
        self.assertTrue((self.folder / "install.previous-v0.9.0").exists())

    @patch.object(updater, "latest_release", return_value="v1.0.0")
    def test_docker_image_update(self, _release):
        root = self.folder
        home = root / "home"
        home.mkdir()
        dotenv = updater.docker_config(root, home, {})
        self.assertEqual(dotenv, home / ".env")
        original = "FATE_PORT=8080\nFATE_IMAGE=old\n"
        dotenv.write_text(original)
        (root / "docker-compose.all-in-one.yml").touch()
        source = root / "apps/server/src/index.ts"
        source.parent.mkdir(parents=True)
        source.touch()
        (root / "apps/server/package.json").write_text('{"version":"0.9.0"}')
        image = "ghcr.io/neouks/fate:v1.0.0"
        self.assertFalse(deploy.can_build_image(root, image))
        self.assertTrue(deploy.can_build_image(root, "ghcr.io/neouks/fate:v0.9.0"))

        def docker(command, **options):
            self.assertEqual(options["env"]["FATE_IMAGE"], image)
            if command[1] == "info":
                result = {"OSType": "linux", "Architecture": "amd64"}
            elif command[1:3] in (["volume", "ls"], ["container", "ls"]) or "ps" in command:
                return subprocess.CompletedProcess(command, 0, "")
            elif "config" in command:
                result = {"name": "fixture", "services": {"fate": {"image": image, "ports": [{"target": 8787}]}},
                          "volumes": {"fate_data": {"name": "fixture_fate_data"}}}
            elif "inspect" in command:
                return subprocess.CompletedProcess(command, 1, stderr="Error: No such image")
            elif command[-1] == "version":
                result = {}
            else:
                self.fail(f"Unexpected Docker operation: {command}")
            return subprocess.CompletedProcess(command, 0, json.dumps(result))

        with patch.object(deploy.subprocess, "run", side_effect=docker), \
                patch.object(deploy, "pull_image", return_value="Error response from daemon: denied") as pull, \
                patch.object(deploy.time, "sleep"):
            with self.assertRaisesRegex(RuntimeError, "Error response from daemon: denied"):
                updater.update_docker(root, dotenv, deploy.deploy, {})
            self.assertEqual(pull.call_count, 2)
        self.assertEqual(dotenv.read_text(), original)
        updater.update_docker(root, dotenv, lambda *_: None, {})
        self.assertEqual(dotenv.read_text(), f"FATE_PORT=8080\nFATE_IMAGE={image}\n")
        (root / ".env").touch()
        self.assertEqual(updater.docker_config(root, home, {}), root / ".env")
