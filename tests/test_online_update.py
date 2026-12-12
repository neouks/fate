"""Exercise release discovery, validation, and update recovery."""

import hashlib
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "packaging/release"))
import online_update


class OnlineUpdateTests(unittest.TestCase):
    def test_release_feed_selects_highest_stable_version(self):
        feed = b'''<feed xmlns="http://www.w3.org/2005/Atom">
        <entry><link rel="alternate" href="https://github.com/neouks/fate/releases/tag/v0.11.1"/></entry>
        <entry><link rel="alternate" href="https://github.com/neouks/fate/releases/tag/v0.12.0-rc.1"/></entry>
        <entry><link rel="alternate" href="https://github.com/neouks/fate/releases/tag/v0.11.2"/></entry>
        </feed>'''
        self.assertEqual(online_update.latest_release(lambda request, **_kwargs:
                         io.BytesIO(feed if request.full_url.endswith("releases.atom") else b"")),
                         "v0.11.2")

    def test_unpublished_tag_is_not_offered(self):
        feed = b'''<feed xmlns="http://www.w3.org/2005/Atom"><entry>
        <link rel="alternate" href="https://github.com/neouks/fate/releases/tag/v0.12.0"/>
        </entry></feed>'''
        def open_url(request, **_kwargs):
            if request.full_url.endswith("releases.atom"):
                return io.BytesIO(feed)
            raise OSError("404")
        with self.assertRaisesRegex(RuntimeError, "尚未就绪"):
            online_update.latest_release(open_url)

    def test_download_verifies_asset_checksum(self):
        with tempfile.TemporaryDirectory() as temp:
            name = "fate-source-linux-x64.zip"
            data = b"release archive"
            checksum = hashlib.sha256(data).hexdigest().encode() + b"  " + name.encode() + b"\n"

            def open_url(request, **_kwargs):
                return io.BytesIO(checksum if request.full_url.endswith(".sha256") else data)

            archive = online_update.download_source("v0.12.0", "linux-x64", temp, open_url)
            self.assertEqual(archive.read_bytes(), data)
            with self.assertRaisesRegex(RuntimeError, "SHA-256"):
                online_update.download_source("v0.12.0", "linux-x64", temp,
                    lambda request, **_kwargs: io.BytesIO(checksum if request.full_url.endswith(".sha256") else b"tampered"))

    def test_source_update_builds_new_tree_and_restores_old_on_failure(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / "fate"
            home = Path(temp) / "home"
            root.mkdir()
            home.mkdir()
            (root / "apps/server").mkdir(parents=True)
            (root / "apps/server/package.json").write_text('{"version":"0.11.2"}')
            (root / "old-file").write_text("previous")
            archive = Path(temp) / "new.zip"
            with ZipFile(archive, "w") as bundle:
                bundle.writestr("apps/server/package.json", '{"version":"0.12.0"}')
                bundle.writestr("web/package.json", '{"version":"0.12.0"}')
                bundle.writestr("packaging/local/launcher.mjs", "new launcher")

            with self.assertRaisesRegex(RuntimeError, "compile failed"):
                online_update.install_source(root, home, archive, "0.12.0",
                                             lambda *_args: (_ for _ in ()).throw(RuntimeError("compile failed")))
            self.assertEqual((root / "old-file").read_text(), "previous")
            self.assertFalse((Path(temp) / "fate.previous-v0.11.2").exists())
            self.assertTrue(online_update.install_source(root, home, archive, "0.12.0",
                                                         lambda new_root, *_args: self.assertTrue(
                                                             (new_root / "web/package.json").is_file())))
            self.assertEqual(json.loads((root / "web/package.json").read_text())["version"], "0.12.0")
            self.assertEqual((Path(temp) / "fate.previous-v0.11.2/old-file").read_text(), "previous")

    def test_source_archive_rejects_path_traversal(self):
        with tempfile.TemporaryDirectory() as temp:
            archive = Path(temp) / "bad.zip"
            with ZipFile(archive, "w") as bundle:
                bundle.writestr("../outside", "overwrite")
            with self.assertRaisesRegex(RuntimeError, "无效路径"):
                online_update.extract_source(archive, Path(temp) / "target", "0.12.0")
            self.assertFalse((Path(temp) / "outside").exists())

    def test_build_source_loads_workspace_from_new_install(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            local = root / "packaging/local"
            local.mkdir(parents=True)
            (local / "workspace.py").write_text(
                "def prepare_workspace(root, env):\n    env['FATE_WORKSPACE_VERSION'] = 'new'\n")
            (local / "node_runtime.py").write_text(
                "from pathlib import Path\n"
                "def user_cache_dir(env):\n    return Path('/tmp')\n"
                "def ensure_node(path, env):\n    return 'node'\n")
            with patch.dict(sys.modules, {"workspace": type("OldWorkspace", (), {
                    "prepare_workspace": staticmethod(lambda *_args: (_ for _ in ()).throw(
                        RuntimeError("old workspace used")))})}), \
                    patch.object(online_update.subprocess, "run") as run:
                online_update.build_source(root, root / "home")
            self.assertEqual(run.call_args.kwargs["env"]["FATE_WORKSPACE_VERSION"], "new")

    def test_docker_update_persists_tag_only_after_success(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(online_update, "latest_release", return_value="v0.12.0"):
            root = Path(temp)
            dotenv = root / ".env"
            dotenv.write_text("FATE_PORT=8999\nFATE_IMAGE=ghcr.io/neouks/fate:v0.11.2\n")
            def failed(*_args):
                raise RuntimeError("pull failed")
            with self.assertRaisesRegex(RuntimeError, "pull failed"):
                online_update.update_docker(root, dotenv, failed, {})
            self.assertIn("v0.11.2", dotenv.read_text())
            seen = []
            online_update.update_docker(root, dotenv, lambda *_args: seen.append(_args[2]["FATE_IMAGE"]), {})
            self.assertEqual(seen, ["ghcr.io/neouks/fate:v0.12.0"])
            self.assertIn("FATE_PORT=8999", dotenv.read_text())
            self.assertIn("FATE_IMAGE=ghcr.io/neouks/fate:v0.12.0", dotenv.read_text())


if __name__ == "__main__":
    unittest.main()
