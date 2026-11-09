#!/usr/bin/env bash
# Connects an agent on this machine to a tool-permit gateway. Run it on the
# machine where the agent runs, not on the gateway host.
#
# It asks for the agent's key without showing it (so the key stays out of
# the shell history), checks the key with the gateway, and adds the MCP
# server "tool-permit" to the agent's config, with a tool timeout a little
# longer than the 12 hours a call can wait. It replaces an earlier
# "tool-permit" server.
#
# Usage: scripts/connect-agent.sh claude|codex URL
# Example: scripts/connect-agent.sh claude https://gateway.example.ts.net:3918/mcp
#
# The key is AGENT_KEY_<AGENT> in secrets.env on the gateway host. To pass it
# without a prompt: scripts/connect-agent.sh codex URL < key-file
set -euo pipefail

# 12 hours and 5 minutes. Keep it longer than TOOL_PERMIT_MAX_WAIT.
TIMEOUT_SEC=43500

if [[ $# -ne 2 || ! "$1" =~ ^(claude|codex)$ ]]; then
  sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'
  exit 1
fi
AGENT=$1
URL=$2
if [[ ! "$URL" =~ ^https?://[A-Za-z0-9.:-]+(/[A-Za-z0-9._/-]*)?$ ]]; then
  echo "Bad URL '$URL'. Example: https://gateway.example.ts.net:3918/mcp" >&2
  exit 1
fi

if [[ -t 0 ]]; then
  read -rsp "Key for $AGENT (input hidden): " KEY
  echo
else
  read -r KEY || true # the last line may have no newline
fi
if [[ ! "$KEY" =~ ^tp_[0-9a-f]{64}$ ]]; then
  echo "That is not an agent key. Agent keys look like tp_ and 64 hex digits." >&2
  exit 1
fi

# The gateway answers an MCP initialize request with 200 for a valid key.
status=$(curl -s -m 15 -o /dev/null -w '%{http_code}' -X POST "$URL" \
  -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"connect-agent","version":"0"}}}' \
  || true)
case "$status" in
  200) ;;
  401 | 403) echo "The gateway at $URL refused the key." >&2; exit 1 ;;
  000) echo "Cannot reach the gateway at $URL." >&2; exit 1 ;;
  *) echo "The gateway at $URL answered HTTP $status, not 200." >&2; exit 1 ;;
esac

case "$AGENT" in
  claude)
    claude mcp remove --scope user tool-permit >/dev/null 2>&1 || true
    claude mcp add-json --scope user tool-permit "$(printf \
      '{"type":"http","url":"%s","headers":{"Authorization":"Bearer %s"},"timeout":%d}' \
      "$URL" "$KEY" $((TIMEOUT_SEC * 1000)))" >/dev/null
    echo "Claude Code uses tool-permit at $URL. New sessions get its tools."
    ;;
  codex)
    # The file holds the key, so new files are readable by this user only.
    umask 077
    config="${CODEX_HOME:-$HOME/.codex}/config.toml"
    mkdir -p "$(dirname "$config")"
    touch "$config"
    cp "$config" "$config.bak-before-connect-agent"
    # Drop an earlier [mcp_servers.tool-permit] table, its subtables, the
    # comment this script writes, and blank lines at the end. Then add the
    # new table at the end.
    awk '
      /^[[:space:]]*\[/ { skip = ($0 ~ /^[[:space:]]*\[mcp_servers\.("tool-permit"|tool-permit)[].]/) }
      skip { next }
      /^# tool-permit: each tool call waits/ { next }
      /^[[:space:]]*$/ { blanks++; next }
      { for (; blanks > 0; blanks--) print ""; print }
    ' "$config.bak-before-connect-agent" > "$config.tmp"
    {
      echo
      echo "# tool-permit: each tool call waits for the owner's approval, for up to 12 hours."
      echo "[mcp_servers.tool-permit]"
      echo "url = \"$URL\""
      echo "http_headers = { Authorization = \"Bearer $KEY\" }"
      echo "tool_timeout_sec = $TIMEOUT_SEC"
    } >> "$config.tmp"
    chmod --reference="$config" "$config.tmp" 2>/dev/null || chmod 600 "$config.tmp"
    mv "$config.tmp" "$config"
    echo "Codex uses tool-permit at $URL (in $config). New sessions get its tools."
    ;;
esac
