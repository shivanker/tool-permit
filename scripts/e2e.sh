#!/usr/bin/env bash
# Runs the end-to-end tests (crates/e2e) against the docker compose stack.
#
# Usage: scripts/e2e.sh [IMAGE]
# Without IMAGE, it builds the image from this checkout as tool-permit:e2e.
#
# The stack runs as its own compose project on free ports, so it does not
# touch a deployment on the same host. The compose logs go to
# target/e2e-compose.log.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
IMAGE=${1:-}
if [[ -z "$IMAGE" ]]; then
  IMAGE=tool-permit:e2e
  docker build -t "$IMAGE" "$REPO"
fi

free_port() {
  python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])'
}

WORK=$(mktemp -d)
PROJECT="tool-permit-e2e-$$"
export TOOL_PERMIT_IMAGE=$IMAGE
TOOL_PERMIT_HTTP_PORT=$(free_port)
TOOL_PERMIT_GATEWAY_PORT=$(free_port)
export TOOL_PERMIT_HTTP_PORT TOOL_PERMIT_GATEWAY_PORT
"$REPO/scripts/new-deployment.sh" "$WORK/deploy" e2e-agent > /dev/null

compose() { docker compose --project-directory "$WORK/deploy" -p "$PROJECT" "$@"; }
cleanup() {
  mkdir -p "$REPO/target"
  compose logs --no-color > "$REPO/target/e2e-compose.log" 2>&1 || true
  compose down --volumes --timeout 5 > /dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

compose up --detach --quiet-pull
API_URL="http://127.0.0.1:$TOOL_PERMIT_HTTP_PORT"
for _ in $(seq 1 100); do
  if curl --silent --fail "$API_URL/api/health" > /dev/null \
    && (echo > "/dev/tcp/127.0.0.1/$TOOL_PERMIT_GATEWAY_PORT") 2> /dev/null; then
    break
  fi
  sleep 0.2
done

# shellcheck disable=SC1091
source "$WORK/deploy/secrets.env"
run_tests() {
  E2E_API_URL=$API_URL \
  E2E_GATEWAY_URL="http://127.0.0.1:$TOOL_PERMIT_GATEWAY_PORT/mcp" \
  E2E_OWNER_TOKEN=$TOOL_PERMIT_OWNER_TOKEN \
  E2E_AGENT_KEY=$AGENT_KEY_E2E_AGENT \
    cargo test --locked --package e2e "$@"
}
run_tests

# With tool-permit stopped, the gateway must refuse everything.
compose stop tool-permit > /dev/null 2>&1
run_tests -- --ignored --exact nothing_passes_while_tool_permit_is_stopped
