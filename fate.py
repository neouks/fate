"""One entry point for native/Docker builds, service startup and release ZIPs."""

import argparse
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parent


def port(value):
    number = int(value)
    if not 1 <= number <= 65535:
        raise argparse.ArgumentTypeError("port must be between 1 and 65535")
    return str(number)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("local", "docker"), nargs="?", default="local")
    parser.add_argument("action", choices=("run", "build", "release"), nargs="?", default="run",
                        help="run: build and start; build: compile only; release: build-check and package source ZIP")
    parser.add_argument("--port", type=port, help="HTTP port (default: config or 8787)")
    parser.add_argument("--bind", help="HTTP listen address (default: config or 127.0.0.1)")
    parser.add_argument("--proxy-port", type=port, help="local proxy port (default: 8788)")
    parser.add_argument("--output", type=Path, help="release ZIP path (relative to project root)")
    args = parser.parse_args()
    if args.action != "run" and any((args.port, args.bind, args.proxy_port)):
        parser.error("port/bind options apply only to run")
    if args.output and args.action != "release":
        parser.error("--output applies only to release")
    env = os.environ.copy()
    for key, value in (("FATE_PORT", args.port), ("FATE_BIND", args.bind), ("FATE_PROXY_PORT", args.proxy_port)):
        if value is not None:
            env[key] = value

    def run(*command):
        subprocess.run([str(part) for part in command], cwd=ROOT, env=env, check=True)

    if args.action == "release":
        package = "native" if args.mode == "local" else "full"
        output = args.output or Path("artifacts") / f"fate-{package}.zip"
        run(sys.executable, ROOT / "packaging" / package / "build.py", "--source", ROOT,
            "--output", output)
        return

    if args.mode == "local":
        node = shutil.which("node")
        if not node:
            parser.error("Node.js 22.19+ with npm is required")
        env["FATE_ROOT"] = str(ROOT)
        launcher = ROOT / "packaging/native/launcher.mjs"
        if args.action == "run":
            os.execve(node, [node, str(launcher), "run"], env)
        run(node, launcher, "build")
        return

    if not shutil.which("docker"):
        parser.error("Docker with Compose v2 is required")
    compose = ("docker", "compose", "--project-directory", ROOT, "-f", ROOT / "docker-compose.yml")
    run(*compose, "version")
    if args.action == "build":
        # Compose interpolates the database password even when only building.
        env.setdefault("POSTGRES_PASSWORD", secrets.token_hex(24))
        run(*compose, "build", "series")
    else:
        dotenv = ROOT / ".env"
        if not dotenv.exists() and not env.get("POSTGRES_PASSWORD"):
            with dotenv.open("x", encoding="utf-8") as target:
                os.chmod(dotenv, 0o600)
                target.write(f"POSTGRES_PASSWORD={secrets.token_hex(24)}\n")
            print("Created .env with a random database password.", flush=True)
        run(*compose, "up", "-d", "--build", "--wait")
        print("Fate HTTP address:", flush=True)
        run(*compose, "port", "series", "8787")


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(130)
    except (OSError, subprocess.CalledProcessError) as error:
        print(f"Failed: {error}", file=sys.stderr)
        sys.exit(error.returncode if isinstance(error, subprocess.CalledProcessError) else 1)
