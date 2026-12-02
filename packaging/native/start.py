"""Configure PostgreSQL, install target dependencies, then start Fate."""

import os
from pathlib import Path
import shutil
import sys
sys.dont_write_bytecode = True
from database import configure_database

try:
    root = Path(__file__).resolve().parent
    node = shutil.which("node")
    if not node:
        raise ValueError("请先安装 Node.js 22.19+（含 npm）。")
    env = configure_database(root, os.environ)
    env["FATE_ROOT"] = str(root)
    os.execve(node, [node, str(root / "launcher.mjs"), "start"], env)
except (EOFError, KeyboardInterrupt):
    print("\n已退出。")
except (OSError, ValueError) as error:
    print(f"启动失败：{error}", file=sys.stderr)
    sys.exit(1)
