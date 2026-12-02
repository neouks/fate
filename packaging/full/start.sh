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
if [ -f fate-image.tar ]; then
  docker load -i fate-image.tar
else
  docker compose build --pull fate
fi
docker compose pull postgres
docker compose up -d --wait
printf 'Fate is ready at http://%s/\n' "$(docker compose port fate 8787)"
