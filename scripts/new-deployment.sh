#!/usr/bin/env bash
# Creates a tool-permit deployment in a new folder:
#   compose.yaml               a copy of deploy/compose.yaml
#   policy.toml                which messages are allowed, held or denied
#   .env                       a new owner token for the approval app
#   agentgateway/config.yaml   a new API key for each agent (hashes only)
#   secrets.env                the owner token and the agent keys
#
# Usage: scripts/new-deployment.sh DIR AGENT [AGENT...]
# Example: scripts/new-deployment.sh ~/tool-permit-deploy claude-code codex
#
# Optional settings, copied to .env when set: TOOL_PERMIT_IMAGE,
# TOOL_PERMIT_HTTP_PORT, TOOL_PERMIT_GATEWAY_PORT, TOOL_PERMIT_MAX_WAIT.
set -euo pipefail

if [[ $# -lt 2 ]]; then
  sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'
  exit 1
fi
DIR=$1
shift
REPO="$(cd "$(dirname "$0")/.." && pwd)"

if [[ -e "$DIR/compose.yaml" ]]; then
  echo "$DIR already has a deployment." >&2
  exit 1
fi
seen=" "
for agent in "$@"; do
  if [[ ! "$agent" =~ ^[a-z0-9][a-z0-9-]*$ ]]; then
    echo "Bad agent name '$agent'. Use lowercase letters, digits and '-'." >&2
    exit 1
  fi
  if [[ "$seen" == *" $agent "* ]]; then
    echo "The agent name '$agent' appears twice." >&2
    exit 1
  fi
  seen+="$agent "
done

random() { openssl rand -hex 32; }
sha256() {
  if command -v sha256sum >/dev/null; then
    printf '%s' "$1" | sha256sum | cut -d' ' -f1
  else
    printf '%s' "$1" | shasum -a 256 | cut -d' ' -f1
  fi
}

mkdir -p "$DIR/agentgateway"
cp "$REPO/deploy/compose.yaml" "$DIR/compose.yaml"
cp "$REPO/deploy/policy.toml" "$DIR/policy.toml"

owner_token=$(random)
(
  umask 077
  echo "TOOL_PERMIT_OWNER_TOKEN=$owner_token" > "$DIR/.env"
  for name in TOOL_PERMIT_IMAGE TOOL_PERMIT_HTTP_PORT TOOL_PERMIT_GATEWAY_PORT TOOL_PERMIT_MAX_WAIT; do
    if [[ -n "${!name:-}" ]]; then echo "$name=${!name}" >> "$DIR/.env"; fi
  done
  {
    echo "# Keep this file private. agentgateway has only hashes of the agent keys."
    echo "TOOL_PERMIT_OWNER_TOKEN=$owner_token"
  } > "$DIR/secrets.env"
)

keys=""
for agent in "$@"; do
  key="tp_$(random)"
  # Quoted, so that YAML reads a name such as 123 or true as text.
  keys+="      - keyHash: sha256:$(sha256 "$key")\n        metadata:\n          agent: \"$agent\"\n"
  var="AGENT_KEY_$(echo "$agent" | tr 'a-z-' 'A-Z_')"
  echo "$var=$key" >> "$DIR/secrets.env"
done

# Replace the empty key list in the template with the new keys.
awk -v keys="$keys" '
  /keys: \[\] # AGENT KEYS/ { sub(/ \[\] # AGENT KEYS/, ""); print; printf "%s", keys; next }
  { print }
' "$REPO/deploy/agentgateway/config.yaml" > "$DIR/agentgateway/config.yaml"
# agentgateway runs as another user, and the config has no secrets. Tool
# credentials go elsewhere (docs/deploy.md, "Tool credentials").
chmod 755 "$DIR/agentgateway"
chmod 644 "$DIR/agentgateway/config.yaml" "$DIR/compose.yaml" "$DIR/policy.toml"

cat <<EOF
Created a tool-permit deployment in $DIR.
The owner token and the agent keys are in $DIR/secrets.env.

Start it:   cd $DIR && docker compose up -d
Approve at: http://127.0.0.1:${TOOL_PERMIT_HTTP_PORT:-7300} (sign in with TOOL_PERMIT_OWNER_TOKEN)
Agents use: http://127.0.0.1:${TOOL_PERMIT_GATEWAY_PORT:-3917}/mcp with "Authorization: Bearer <agent key>"
EOF
