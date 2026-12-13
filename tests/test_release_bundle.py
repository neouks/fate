"""Check the two architecture-specific release archives."""

import importlib.util
import json
from pathlib import Path
import tempfile
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    "release_bundle", ROOT / "packaging" / "release" / "release_bundle.py"
)
release_bundle = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(release_bundle)
sys.path.insert(0, str(ROOT / "packaging/docker"))
sys.path.insert(0, str(ROOT / "packaging/release"))
import deploy
LAUNCH_SPEC = importlib.util.spec_from_file_location(
    "release_launch", ROOT / "packaging" / "release" / "launch.py"
)
release_launch = importlib.util.module_from_spec(LAUNCH_SPEC)
LAUNCH_SPEC.loader.exec_module(release_launch)


class ReleaseBundleTests(unittest.TestCase):
    def test_scripts_have_target_line_endings_and_unix_permissions(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            shell, batch = root / 'start.sh', root / 'start.bat'
            shell.write_bytes(b'#!/bin/sh\r\nexit 0\r\n')
            shell.chmod(0o644)
            batch.write_bytes(b'@echo off\nexit /b 0\n')
            archive = root / 'scripts.zip'
            with ZipFile(archive, 'w') as bundle:
                for file in (shell, batch):
                    release_bundle.write_release_file(bundle, file, file.name)
            with ZipFile(archive) as bundle:
                self.assertEqual(bundle.read('start.sh'), b'#!/bin/sh\nexit 0\n')
                self.assertEqual(bundle.getinfo('start.sh').external_attr >> 16 & 0o777, 0o755)
                self.assertEqual(bundle.getinfo('start.sh').create_system, 3)
                self.assertEqual(bundle.read('start.bat'), b'@echo off\r\nexit /b 0\r\n')

    def test_docker_and_source_bundles(self):
        for target, platform, starter in (
            ("linux-x64", "linux/amd64", "start.sh"),
            ("win32-arm64", "linux/arm64", "start.bat"),
        ):
            with self.subTest(target=target), tempfile.TemporaryDirectory() as temp:
                docker = release_bundle.package_release(ROOT, target, "docker", temp)
                self.assertIn(f"docker-{target}", docker.name)
                self.assertEqual(len(list(Path(temp).iterdir())), 1)
                with ZipFile(docker) as bundle:
                    names = set(bundle.namelist())
                    self.assertIsNone(bundle.testzip())
                    self.assertTrue({"docker-compose.yml", "compose.platform.yaml",
                                     "launch.py", starter, "README.md"} <= names)
                    self.assertIn(f"platform: {platform}", bundle.read("compose.platform.yaml").decode())
                    self.assertIn("deploy.py", names)
                    self.assertIn("online_update.py", names)
                    self.assertIn("docker-compose.all-in-one.yml", names)
                    self.assertFalse(any(name.startswith("skills/") for name in names))
                    self.assertFalse(any(name.startswith(("apps/server/src/", "web/src/")) for name in names))
                source = release_bundle.package_release(ROOT, target, "source", temp)
                self.assertIn(f"source-{target}", source.name)
                self.assertEqual(len(list(Path(temp).iterdir())), 2)
                with ZipFile(source) as bundle:
                    names = set(bundle.namelist())
                    self.assertIsNone(bundle.testzip())
                    self.assertTrue({"fate.py", "fate.sh", "fate.bat", "RELEASE.md",
                                     "packaging/local/launcher.mjs", "packaging/local/defaults.mjs",
                                     "apps/server/src/db/defaults/dictionaries.json",
                                     "packaging/docker/browser/package-lock.json", "apps/server/src/index.ts",
                                     "web/src/app/(external)/page.tsx", "web/package-lock.json",
                                     "pnpm-lock.yaml", "CHANGELOG.md", "compose.platform.yaml"} <= names)
                    self.assertIn(f"platform: {platform}", bundle.read("compose.platform.yaml").decode())
                    self.assertFalse(any("node_modules/" in name or name.endswith("jwt.key") or
                                         name.startswith(("data/", "artifacts/")) or name == ".env"
                                         for name in names))
                    self.assertIn(".dockerignore", names)
                    self.assertTrue(any("agent/fixtures/" in name and name.endswith(".json") for name in names))
                    self.assertTrue(any(name.endswith("playwright-tests.md") for name in names))
                    self.assertTrue(all(release_bundle.delivery_file(name) for name in names if name != ".dockerignore"))
                    self.assertEqual({Path(name).name for name in names if name.startswith("apps/server/scripts/")},
                                     release_bundle.SERVER_SCRIPTS)

    def test_filters_generated_files_but_keeps_runtime_data(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            for name in ("tool.test.js", "test_helper.py", "smoke.py", "output.log", "scratch.tmp", "old.bak",
                         "nested/__tests__/fixture.json", "isolated-inventory/session.ts", "fixtures/prompts.json",
                         "runtime.ts", "playwright-tests.md"):
                file = root / name
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_text("fixture", encoding="utf-8")
            self.assertEqual({file.relative_to(root).as_posix() for file in release_bundle.regular_files(root)},
                             {"fixtures/prompts.json", "runtime.ts", "playwright-tests.md"})

    def test_rejects_links_in_source_tree(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "runtime.ts").write_text("fixture", encoding="utf-8")
            try:
                (root / "linked.ts").symlink_to(root / "runtime.ts")
            except OSError:
                self.skipTest("symbolic links unavailable")
            with self.assertRaisesRegex(ValueError, "链接"):
                list(release_bundle.regular_files(root))
            (root / "linked.ts").unlink()
            (root / "node_modules").symlink_to(root / "missing-cache", target_is_directory=True)
            self.assertEqual(list(release_bundle.regular_files(root)), [root / "runtime.ts"])

    def test_unknown_target_does_not_publish(self):
        with tempfile.TemporaryDirectory() as temp:
            with self.assertRaisesRegex(ValueError, "不支持"):
                release_bundle.package_release(ROOT, "unknown", "docker", temp)
            with self.assertRaisesRegex(ValueError, "不支持"):
                release_bundle.package_release(ROOT, "linux-x64", "unknown", temp)
            self.assertEqual(list(Path(temp).iterdir()), [])

    def test_docker_launch_uses_packaged_compose_files(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "docker-compose.all-in-one.yml").write_text("services: {}\n", encoding="utf-8")
            (root / "compose.all-in-one.platform.yaml").write_text("services: {}\n", encoding="utf-8")
            calls = []

            def fake_run(command, **kwargs):
                calls.append(command)
                if command[1]=='info':return SimpleNamespace(stdout=json.dumps({'OSType':'linux','Architecture':'amd64'}),returncode=0)
                if command[-3:]==['config','--format','json']:return SimpleNamespace(stdout=json.dumps({'services':{'fate':{'image':'fate:test'}}}),returncode=0)
                if command[1:3]==['image','inspect']:return SimpleNamespace(stdout=json.dumps([{'Os':'linux','Architecture':'amd64'}]),returncode=0)
                return SimpleNamespace(stdout="127.0.0.1:8787\n",returncode=0)

            with patch.object(release_launch, "ROOT", root), \
                 patch.object(release_launch.shutil, "which", return_value="docker"), \
                 patch.object(deploy.subprocess, "run", side_effect=fake_run), \
                 patch.object(sys, "argv", ["launch.py"]):
                release_launch.main()

            self.assertFalse((root / ".env").exists())
            self.assertTrue(any(command[-2:]==['pull','fate'] for command in calls if command[1]=="compose"))
            self.assertEqual(calls[-1][-3:], ["port", "fate", "8787"])
            self.assertTrue(all(str(root.resolve() / "compose.all-in-one.platform.yaml") in command for command in calls if command[1]=="compose"))


if __name__ == "__main__":
    unittest.main()
