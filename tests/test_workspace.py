"""Migration keeps local state intact and can run more than once."""

import importlib.util
from pathlib import Path
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("workspace", ROOT / "packaging/local/workspace.py")
workspace = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(workspace)


class WorkspaceTests(unittest.TestCase):
    def test_moves_existing_state_and_keeps_legacy_paths(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            root, home = base / "source", base / "settings"
            (root / "web" / ".next-check").mkdir(parents=True)
            (root / "apps/server/data").mkdir(parents=True)
            (root / "artifacts").mkdir()
            (root / "artifacts" / "release.zip").write_text("release")
            (root / "config.json").write_text('{"server": {}}')
            (root / "apps/server/data" / "evidence").write_text("saved")
            env = {"FATE_HOME": str(home), "FATE_CACHE_DIR": str(base / "npm-cache")}
            self.assertEqual(workspace.prepare_workspace(root, env), home.resolve())
            home = home.resolve()
            self.assertEqual((home / "artifacts/release.zip").read_text(), "release")
            self.assertEqual((home / "legacy/server-data/evidence").read_text(), "saved")
            self.assertTrue((root / "artifacts").is_symlink())
            self.assertEqual((root / "web/.next-check").resolve(), home / "build/web/.next-check")
            self.assertEqual(env["FATE_CONFIG"], str(home / "config.json"))
            workspace.prepare_workspace(root, env)
            self.assertEqual((root / "config.json").read_text(), '{"server": {}}')

    def test_refuses_to_merge_different_existing_directories(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            source, target = base / "source", base / "home"
            source.mkdir()
            target.mkdir()
            with self.assertRaises(FileExistsError):
                workspace._migrate(source, target, True)
            self.assertTrue(source.is_dir())
            self.assertTrue(target.is_dir())

    def test_keeps_broken_legacy_link_for_recovery(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            source, target = base / "old", base / "new"
            source.symlink_to(base / "missing", target_is_directory=True)
            with self.assertRaises(FileNotFoundError):
                workspace._migrate(source, target, True)
            self.assertTrue(source.is_symlink())

    def test_recovers_interrupted_static_export_without_overwriting_previous(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            root, home = base / "source", base / "settings"
            (root / "web").mkdir(parents=True)
            env = {"FATE_HOME": str(home), "FATE_CACHE_DIR": str(base / "cache")}
            workspace.prepare_workspace(root, env)
            source, target = root / "web/out", home / "build/web/out"
            source.unlink()
            source.mkdir()
            (source / "index.html").write_text("partial")
            (target / "index.html").write_text("complete")
            workspace.prepare_workspace(root, env)
            self.assertEqual((source / "index.html").read_text(), "complete")
            self.assertTrue(any(path.name.startswith("out.incomplete-") for path in target.parent.iterdir()))

    def test_platform_config_paths(self):
        home = Path("/tmp/example-home")
        self.assertEqual(workspace.config_home({}, "darwin", home), home / "Library/Application Support/Fate")
        self.assertEqual(workspace.config_home({"XDG_CONFIG_HOME": "/tmp/settings"}, "linux", home), Path("/tmp/settings/fate"))
        self.assertEqual(workspace.config_home({"FATE_HOME": "/tmp/portable"}, "win32", home), Path("/tmp/portable").resolve())


if __name__ == "__main__":
    unittest.main()
