#!/bin/sh
set -eu
cd "$(dirname "$0")"
if ! command -v docker >/dev/null 2>&1; then
  echo "Docker is required. Install Docker Desktop or Docker Engine with Compose." >&2
  exit 1
fi
if ! docker compose version >/dev/null 2>&1; then
  echo "Docker Compose v2 is required." >&2
  exit 1
fi
if [ ! -f .env ]; then
  password=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')
  sed "s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=$password/" .env.example > .env
  chmod 600 .env
  echo "Created .env with a random database password."
fi
saved_port=$(sed -n 's/^FATE_PORT=//p' .env | tail -n 1 | tr -d '\r')
port=${FATE_PORT:-${saved_port:-8787}}
if [ -t 0 ] && [ -z "${FATE_PORT:-}" ]; then
  while :; do
    printf 'Page port [%s]: ' "$port"
    IFS= read -r entered_port
    candidate=${entered_port:-$port}
    case "$candidate" in ''|*[!0-9]*) echo 'Port must be 1-65535.'; continue;; esac
    if [ "$candidate" -ge 1 ] 2>/dev/null && [ "$candidate" -le 65535 ] 2>/dev/null; then
      port=$candidate
      break
    fi
    echo 'Port must be 1-65535.'
  done
fi
case "$port" in ''|*[!0-9]*) echo 'Invalid page port.' >&2; exit 1;; esac
if ! [ "$port" -ge 1 ] 2>/dev/null || ! [ "$port" -le 65535 ] 2>/dev/null; then
  echo 'Port must be 1-65535.' >&2
  exit 1
fi
port=$(expr "$port" + 0)
temporary=$(mktemp .env.XXXXXX)
trap 'rm -f "$temporary"' EXIT HUP INT TERM
awk -v port="$port" '!/^FATE_PORT=/ { print } END { print "FATE_PORT=" port }' .env > "$temporary"
mv "$temporary" .env
export FATE_PORT=$port
if [ -f fate-image.tar ]; then
  docker load -i fate-image.tar
else
  echo 'Missing fate-image.tar. Build a Docker release first.' >&2
  exit 1
fi
docker compose pull postgres
docker compose up -d --wait
printf 'Fate is ready at http://%s/\n' "$(docker compose port fate 8787)"
