"""Current runtime paths are linked without moving existing data."""

import importlib.util
from pathlib import Path
import tempfile
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("workspace", ROOT / "packaging/local/workspace.py")
workspace = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(workspace)


class WorkspaceTests(unittest.TestCase):
    def test_creates_current_layout_and_is_idempotent(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            root, home = base / "source", base / "settings"
            (root / "web").mkdir(parents=True)
            env = {"FATE_HOME": str(home), "FATE_CACHE_DIR": str(base / "npm-cache")}
            self.assertEqual(workspace.prepare_workspace(root, env), home.resolve())
            home = home.resolve()
            self.assertTrue((home / "build/web/out").is_dir())
            self.assertTrue((base / "npm-cache").is_dir())
            self.assertTrue(workspace._is_link(root / "artifacts"))
            self.assertEqual((root / "web/out").resolve(), home / "build/web/out")
            self.assertEqual(env["FATE_CONFIG"], str(home / "config.json"))
            self.assertEqual(env["FATE_PYTHON_EXECUTABLE"], sys.executable)
            self.assertEqual(env["npm_config_python"], sys.executable)
            workspace.prepare_workspace(root, env)
            self.assertEqual((root / "artifacts").resolve(), home / "artifacts")

    def test_refuses_old_directory_without_moving_it(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            root, home = base / "source", base / "home"
            (root / "web").mkdir(parents=True)
            (root / "data").mkdir()
            (root / "data" / "record").write_text("saved")
            with self.assertRaisesRegex(FileExistsError, "已有独立内容"):
                workspace.prepare_workspace(root, {"FATE_HOME": str(home)})
            self.assertEqual((root / "data/record").read_text(), "saved")
            self.assertFalse((home / "data/record").exists())

    def test_rejects_foreign_link_without_replacing_it(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            root, home = base / "source", base / "settings"
            (root / "web").mkdir(parents=True)
            source = root / "web/out"
            try:
                source.symlink_to(base / "missing", target_is_directory=True)
            except OSError:
                self.skipTest("symbolic links unavailable")
            with self.assertRaisesRegex(FileExistsError, "不是当前用户目录"):
                workspace.prepare_workspace(root, {"FATE_HOME": str(home)})
            self.assertTrue(source.is_symlink())

    def test_platform_config_paths(self):
        home = Path("/tmp/example-home")
        self.assertEqual(workspace.config_home({}, "darwin", home), home / "Library/Application Support/Fate")
        self.assertEqual(workspace.config_home({"XDG_CONFIG_HOME": "/tmp/settings"}, "linux", home), Path("/tmp/settings/fate"))
        self.assertEqual(workspace.config_home({"FATE_HOME": "/tmp/portable"}, "win32", home), Path("/tmp/portable").resolve())


if __name__ == "__main__":
    unittest.main()
