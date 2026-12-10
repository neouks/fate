"""Start a packaged Fate release; one image includes the database."""
from pathlib import Path
import shutil
import subprocess
import sys
from deploy import deploy

ROOT = Path(__file__).resolve().parent

def main():
    if not shutil.which("docker"):
        raise ValueError("请先安装 Docker 和 Compose v2。")
    deploy(ROOT)

if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(130)
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        print(f"执行失败：{error}", file=sys.stderr)
        sys.exit(error.returncode if isinstance(error, subprocess.CalledProcessError) else 1)
