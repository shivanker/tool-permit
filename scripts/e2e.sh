#!/usr/bin/env bash
# The Docker end-to-end test: builds the image, starts the test stack
# (deploy/compose.yaml + deploy/compose.test.yaml: the app, Postgres and the
# fake Google), and checks it from outside like a browser and an agent would.
# It stops and removes the stack, its volumes and its keys at the end, also
# when a check fails.
#
#   scripts/e2e.sh
#
# E2E_PORT (default 18480) is the port on 127.0.0.1 that the app is published
# on, E2E_FAKE_GOOGLE_PORT (default 18490) the fake Google's.
# It builds images locally and pushes nothing.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
port="${E2E_PORT:-18480}"
app="http://localhost:${port}"     # the app host name
mcp="http://127.0.0.1:${port}"     # the agents' host name

work="$(mktemp -d "${TMPDIR:-/tmp}/tool-permit-e2e.XXXXXX")"
export COMPOSE_PROJECT_NAME="tool-permit-e2e"
export APP_PORT="$port"
export FAKE_GOOGLE_PORT="${E2E_FAKE_GOOGLE_PORT:-18490}"
export SECRETS_DIR="$work/secrets"
# A throwaway password for the throwaway database.
POSTGRES_PASSWORD="$(openssl rand -hex 16)"
export POSTGRES_PASSWORD
compose=(docker compose -f "$root/deploy/compose.yaml" -f "$root/deploy/compose.test.yaml")

cleanup() {
  local status=$?
  if [[ $status -ne 0 ]]; then
    [[ -f "$work/up.log" ]] && tail -30 "$work/up.log" >&2
    echo "--- the app's log (last 50 lines) ---" >&2
    "${compose[@]}" logs --no-color --tail 50 app >&2 || true
  fi
  "${compose[@]}" down --volumes --remove-orphans --timeout 5 >/dev/null 2>&1 || true
  command rm -rf "$work"
  exit "$status"
}
trap cleanup EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

mkdir -p "$SECRETS_DIR"
openssl rand -base64 32 >"$SECRETS_DIR/vault_key"
openssl rand -base64 32 >"$SECRETS_DIR/history_key"
# The container's user (uid 1000) must read them; they are test keys.
chmod 644 "$SECRETS_DIR"/*

echo "Building and starting the test stack..."
"${compose[@]}" up --detach --build --wait --wait-timeout 180 >"$work/up.log" 2>&1

# get <url> [curl options...]: prints the status; headers go to $work/h, the body to $work/b.
get() {
  local url="$1"
  shift
  curl -sS -o "$work/b" -D "$work/h" -w '%{http_code}' "$@" "$url"
}
header() { grep -i "^$1:" "$work/h" | head -1 | cut -d' ' -f2- | tr -d '\r'; }
expect_header() {
  local value
  value="$(header "$1")"
  [[ "$value" == "$2" ]] || fail "$3: $1 is '$value', expected '$2'"
}

csp="default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
app_headers() {
  expect_header content-security-policy "$csp" "$1"
  expect_header x-content-type-options nosniff "$1"
  expect_header referrer-policy no-referrer "$1"
  expect_header cross-origin-opener-policy same-origin "$1"
  expect_header cross-origin-resource-policy same-origin "$1"
  [[ -n "$(header permissions-policy)" ]] || fail "$1: no Permissions-Policy"
}

echo "Checking the app host name..."
[[ "$(get "$app/")" == 200 ]] || fail "/ is not 200"
grep -q '<div id="root">' "$work/b" || fail "/ is not the app"
app_headers "/"
expect_header cache-control no-cache "/"
asset="$(grep -o '/assets/[^"]*\.js' "$work/b" | head -1)"
[[ -n "$asset" ]] || fail "index.html names no script"

[[ "$(get "$app/calls/x")" == 200 ]] || fail "/calls/x is not 200"
grep -q '<div id="root">' "$work/b" || fail "/calls/x is not the app"

[[ "$(get "$app$asset")" == 200 ]] || fail "$asset is not 200"
expect_header content-type "text/javascript; charset=utf-8" "$asset"
expect_header cache-control "public, max-age=31536000, immutable" "$asset"
app_headers "$asset"

for file in /favicon.svg /sw.js /manifest.webmanifest; do
  [[ "$(get "$app$file")" == 200 ]] || fail "$file is not 200"
  app_headers "$file"
done

[[ "$(get "$app/api/health")" == 200 ]] || fail "/api/health is not 200"
grep -q '"ok":true' "$work/b" || fail "/api/health does not say ok"
expect_header cache-control no-store "/api/health"
app_headers "/api/health"

[[ "$(get "$app/assets/missing.js")" == 404 ]] || fail "a missing asset is not 404"
[[ "$(get "$app/mcp/alice" -X POST)" == 404 ]] || fail "/mcp on the app host name is not 404"

echo "Checking the agents' host name..."
status="$(get "$mcp/mcp/alice" -X POST -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' --data '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}')"
[[ "$status" == 401 || "$status" == 503 ]] || fail "/mcp/alice without a key is $status, expected 401 or 503"
expect_header content-security-policy "default-src 'none'; frame-ancestors 'none'" "/mcp/alice"
expect_header cache-control no-store "/mcp/alice"
for path in / /index.html "$asset" /api/health; do
  [[ "$(get "$mcp$path")" == 404 ]] || fail "$path on the agents' host name is not 404"
  ! grep -q '<div id="root">' "$work/b" || fail "$path on the agents' host name serves the app"
done

echo "Checking setup-link in the container..."
link="$("${compose[@]}" exec -T app node src/cli.ts setup-link alice)" || fail "setup-link failed"
# The link holds a one-time token (of a throwaway database); it is not printed.
grep -q "^${app}/setup#[A-Za-z0-9_-]\{20,\}$" <<<"$link" || fail "setup-link printed no link of the app's origin"

echo "Checking the container..."
[[ "$("${compose[@]}" exec -T app id -u)" != 0 ]] || fail "the app runs as root"
! "${compose[@]}" exec -T app sh -c 'touch /app/x' 2>/dev/null || fail "the app's file system is writable"

echo "Checking the fake Google is reachable from the app..."
"${compose[@]}" exec -T app node -e "fetch('http://127.0.0.1:${FAKE_GOOGLE_PORT}/.well-known/openid-configuration').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))" ||
  fail "the app cannot reach the fake Google"

echo "Sending one mail through the whole stack..."
# A second link: the first was only looked at. The link is handed over in the
# environment, so it is not in a process list or in this script's output.
link="$("${compose[@]}" exec -T app node src/cli.ts setup-link alice)" || fail "setup-link failed"
if [[ ! -d "$root/node_modules" ]]; then
  (cd "$root" && npm ci --ignore-scripts >/dev/null 2>&1) || fail "npm ci failed"
fi
(cd "$root" && E2E_SETUP_LINK="$link" node test/manual/e2e-send.ts "$app" "$mcp") || fail "the send did not go through"

echo "e2e: all checks passed"
