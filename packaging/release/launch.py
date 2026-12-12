"""Start a packaged Fate release; one image includes the database."""
from pathlib import Path
import shutil
import subprocess
import sys
from deploy import deploy
from online_update import update_docker

ROOT = Path(__file__).resolve().parent

def main():
    if not shutil.which("docker"):
        raise ValueError("请先安装 Docker 和 Compose v2。")
    if len(sys.argv) > 2 or (len(sys.argv) == 2 and sys.argv[1] != "--update"):
        raise ValueError("用法：start.sh [--update]")
    if len(sys.argv) == 2:
        update_docker(ROOT, ROOT / ".env", deploy)
    else:
        deploy(ROOT)

if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(130)
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        print(f"执行失败：{error}", file=sys.stderr)
        sys.exit(error.returncode if isinstance(error, subprocess.CalledProcessError) else 1)
