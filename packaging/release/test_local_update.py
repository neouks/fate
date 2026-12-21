"""Check release coordination in temporary directories without a live application."""

import json
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
from zipfile import ZipFile

import local_update_supervisor as supervisor

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "local"))
import node_runtime


class LocalUpdateTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)
        self.root = self.folder / "installed"
        self.home = self.folder / "workspace"
        manifest = self.root / "apps/server/package.json"
        manifest.parent.mkdir(parents=True)
        manifest.write_text('{"version":"0.9.0"}', encoding="utf-8")
        self.archive = self.folder / "new.zip"
        with ZipFile(self.archive, "w") as bundle:
            bundle.writestr("apps/server/package.json", '{"version":"1.0.0"}')
            bundle.writestr("web/package.json", '{"version":"1.0.0"}')
            bundle.writestr("packaging/local/launcher.mjs", "")
            bundle.writestr("packaging/local/artifact-transaction.mjs", "")
            bundle.writestr("apps/server/src/index.ts", " ".join(supervisor.STARTUP_GUARDS))
        (self.home / "data").mkdir(parents=True)
        (self.home / "data/sentinel").write_text("keep", encoding="utf-8")

    def version(self):
        return json.loads((self.root / "apps/server/package.json").read_text())["version"]

    def verify_update(self, failure=None, contacted=False):
        calls = []
        rollback = []
        notifications = []
        stop = Mock()
        candidate, previous = Mock(), Mock()
        candidate.poll.return_value = 1 if failure else None

        def build(root, home, token, environment):
            self.assertEqual(self.version(), "1.0.0")
            self.assertTrue(token)
            entry = root / "apps/server/dist/index.js"
            entry.parent.mkdir()
            entry.write_text(" ".join(supervisor.STARTUP_GUARDS), encoding="utf-8")
            return "new-node", {}

        def launch(root, env, node, log):
            calls.append((node, self.version()))
            if node == "new-node" and contacted:
                Path(env["FATE_UPDATE_DB_MARKER"]).touch()
            return candidate if node == "new-node" else previous

        def health(host, port, version, service, ready=None):
            if service is candidate and failure:
                raise RuntimeError(failure)

        def record(*args, **options):
            rollback.append(args[0][-1])

        def update():
            return supervisor.update_local(self.root, self.home, "0.9.0", "old-node", "127.0.0.1",
                                           31917, lambda phase, *args: notifications.append(phase), stop)

        with patch.object(supervisor, "latest_release", return_value="v1.0.0"), \
                patch.object(supervisor, "download_source", return_value=self.archive), \
                patch.object(supervisor, "build_source", side_effect=build), \
                patch.object(supervisor, "launch_service", side_effect=launch), \
                patch.object(supervisor, "wait_for_health", side_effect=health), \
                patch.object(supervisor.subprocess, "run", side_effect=record):
            if failure:
                with self.assertRaisesRegex(RuntimeError, "可能已接触数据库" if contacted else "已恢复原版本"):
                    update()
            else:
                self.assertIs(update(), candidate)
        stop.assert_called_once_with()
        self.assertEqual((self.home / "data/sentinel").read_text(), "keep")
        self.assertEqual(self.version(), "0.9.0" if failure else "1.0.0")
        self.assertEqual(rollback, ["rollback-update" if failure else "commit-update"])
        self.assertEqual(calls, [("new-node", "1.0.0")] + ([("old-node", "0.9.0")] if failure and not contacted else []))
        if not failure:
            self.assertEqual(notifications[-1], "completed")

    def test_confirm_after_health(self):
        self.verify_update()

    def test_restore_source_and_restart_before_database_access(self):
        self.verify_update(failure="start failed")

    def test_restore_source_but_do_not_restart_after_database_access(self):
        self.verify_update(failure="start failed", contacted=True)

    def test_release_rejects_portable_data_inside_source(self):
        (self.root / "config.json").write_text("{}", encoding="utf-8")
        with self.assertRaisesRegex(RuntimeError, "config.json"):
            with supervisor.activate_source(self.root, self.home, self.archive, "1.0.0"):
                self.fail("an unsafe swap was allowed")
        self.assertEqual(self.version(), "0.9.0")

    def test_invalid_archive_fails_before_signaling_shutdown(self):
        self.archive.write_text("invalid zip", encoding="utf-8")
        stop = Mock()
        from zipfile import BadZipFile
        with patch.object(supervisor, "latest_release", return_value="v1.0.0"), \
                patch.object(supervisor, "download_source", return_value=self.archive):
            with self.assertRaises(BadZipFile):
                supervisor.update_local(self.root, self.home, "0.9.0", "node", "127.0.0.1",
                                        31917, Mock(), stop)
        stop.assert_not_called()

    def test_missing_update_guards_never_stop_previous_service(self):
        with ZipFile(self.archive, "w") as bundle:
            bundle.writestr("apps/server/package.json", '{"version":"1.0.0"}')
            bundle.writestr("web/package.json", '{"version":"1.0.0"}')
            bundle.writestr("packaging/local/launcher.mjs", "")
            bundle.writestr("packaging/local/artifact-transaction.mjs", "")
            bundle.writestr("apps/server/src/index.ts", "FATE_UPDATE_READY_FILE")
        stop = Mock()
        with patch.object(supervisor, "latest_release", return_value="v1.0.0"), \
                patch.object(supervisor, "download_source", return_value=self.archive):
            with self.assertRaisesRegex(RuntimeError, "缺少启动确认或平滑停止"):
                supervisor.update_local(self.root, self.home, "0.9.0", "node", "127.0.0.1",
                                        31917, Mock(), stop)
        stop.assert_not_called()

    def test_backup_conflict_fails_before_download_or_shutdown(self):
        self.root.with_name("installed.previous-v0.9.0").mkdir()
        stop = Mock()
        with patch.object(supervisor, "latest_release", return_value="v1.0.0"), \
                patch.object(supervisor, "download_source") as download:
            with self.assertRaisesRegex(RuntimeError, "旧版本备份已存在"):
                supervisor.update_local(self.root, self.home, "0.9.0", "node", "127.0.0.1",
                                        31917, Mock(), stop)
        stop.assert_not_called()
        download.assert_not_called()

    def test_current_release_is_a_noop(self):
        notify, stop = Mock(), Mock()
        with patch.object(supervisor, "latest_release", return_value="v0.9.0"):
            self.assertIsNone(supervisor.update_local(self.root, self.home, "0.9.0", "node", "127.0.0.1",
                                                      31917, notify, stop))
        stop.assert_not_called()
        self.assertEqual(notify.call_args.args[0], "completed")

    @unittest.skipUnless(shutil.which("git"), "Git not available")
    def test_git_activation_returns_head_to_original_on_failure(self):
        root = self.root
        supervisor.run("git", "init", cwd=root)
        supervisor.run("git", "config", "user.email", "fixture@example.test", cwd=root)
        supervisor.run("git", "config", "user.name", "Update fixture", cwd=root)
        manifest = root / "apps/server/package.json"
        supervisor.run("git", "add", ".", cwd=root)
        supervisor.run("git", "commit", "-m", "old", cwd=root)
        original = supervisor.run("git", "rev-parse", "HEAD", cwd=root)
        manifest.write_text('{"version":"1.0.0"}', encoding="utf-8")
        supervisor.run("git", "commit", "-am", "new", cwd=root)
        supervisor.run("git", "tag", "v1.0.0", cwd=root)
        supervisor.run("git", "reset", "--keep", original, cwd=root)
        with self.assertRaisesRegex(RuntimeError, "simulated failure"):
            with supervisor.activate_git(root, "v1.0.0", original):
                self.assertEqual(self.version(), "1.0.0")
                raise RuntimeError("simulated failure")
        self.assertEqual(self.version(), "0.9.0")
        self.assertEqual(supervisor.run("git", "rev-parse", "HEAD", cwd=root), original)


class NodeRuntimeTest(unittest.TestCase):
    def test_replaces_corrupt_cache_only_after_candidate_validation(self):
        with tempfile.TemporaryDirectory() as folder:
            cache = Path(folder)
            destination = cache / f"node-v{node_runtime.NODE_VERSION}-linux-x64"
            destination.mkdir()
            sentinel = destination / "broken-cache"
            sentinel.touch()

            def download(target, directory):
                runtime = directory / "verified-download"
                node = runtime / "bin/node"
                npm = runtime / "lib/node_modules/npm/bin/npm-cli.js"
                node.parent.mkdir(parents=True)
                npm.parent.mkdir(parents=True)
                node.touch()
                if valid:
                    npm.touch()
                return runtime

            env = {"PATH": ""}
            valid = False
            with patch.object(node_runtime, "download_runtime", side_effect=download), \
                    patch.object(node_runtime.subprocess, "check_output", return_value="22.23.5"), \
                    patch("platform.system", return_value="Linux"), patch("platform.machine", return_value="x86_64"):
                with self.assertRaisesRegex(RuntimeError, "已保留原缓存"):
                    node_runtime.ensure_node(cache, env)
                self.assertTrue(sentinel.exists())
                valid = True
                self.assertEqual(node_runtime.ensure_node(cache, env), str(destination / "bin/node"))
                self.assertFalse(sentinel.exists())
