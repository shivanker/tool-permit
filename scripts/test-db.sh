#!/usr/bin/env bash
# Starts the Postgres that the tests use, in Docker, on 127.0.0.1:54329.
# The data is in memory and is gone when the container stops.
#
#   scripts/test-db.sh         start it (does nothing if it runs already)
#   scripts/test-db.sh stop    stop and remove it
set -euo pipefail

name=tool-permit-test-db
port="${TEST_DB_PORT:-54329}"

if [[ "${1:-}" == "stop" ]]; then
  docker rm -f "$name" >/dev/null 2>&1 || true
  exit 0
fi

if [[ -z "$(docker ps -q -f "name=^${name}$")" ]]; then
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker run -d --name "$name" \
    -e POSTGRES_PASSWORD=postgres \
    -p "127.0.0.1:${port}:5432" \
    --tmpfs /var/lib/postgresql/data \
    postgres:17-alpine \
    -c fsync=off -c max_connections=300 >/dev/null
fi

for _ in $(seq 1 60); do
  if docker exec "$name" pg_isready -U postgres -q 2>/dev/null; then
    echo "Postgres for tests is ready on 127.0.0.1:${port}"
    exit 0
  fi
  sleep 0.5
done
echo "Postgres for tests did not start" >&2
exit 1
