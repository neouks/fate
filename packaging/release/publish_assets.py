"""Produce deterministic, checksummed assets for a tagged GitHub Release."""

import argparse
import hashlib
from pathlib import Path
import re
import shutil

from release_bundle import TARGETS, package_release


def release_notes(changelog, version):
    text = Path(changelog).read_text(encoding="utf-8")
    match = re.search(rf"^## {re.escape(version)} - \d{{4}}-\d{{2}}-\d{{2}}\s*$", text, re.M)
    if not match:
        raise ValueError(f"更新日志中没有发布版本 {version}")
    tail = text[match.end():]
    return tail.split("\n## ", 1)[0].strip() + "\n"


def prepare_assets(root, version, destination):
    root, destination = Path(root), Path(destination)
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise ValueError("仅正式语义化版本可生成交付包")
    destination.mkdir(parents=True, exist_ok=True)
    (destination / "release-notes.md").write_text(
        release_notes(root / "CHANGELOG.md", version), encoding="utf-8")
    shutil.copy2(root / "packaging/release/online_update.py", destination / "fate-updater.py")
    for target, _, _, _ in TARGETS:
        for kind in ("source", "docker"):
            archive = package_release(root, target, kind, destination, version=version)
            checksum = hashlib.sha256(archive.read_bytes()).hexdigest()
            archive.with_suffix(".zip.sha256").write_text(
                f"{checksum}  {archive.name}\n", encoding="ascii")
    return destination


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("version")
    parser.add_argument("destination", type=Path)
    args = parser.parse_args()
    prepare_assets(Path(__file__).resolve().parents[2], args.version, args.destination)
