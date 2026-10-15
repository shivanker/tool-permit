#!/usr/bin/env bash
# Downloads the pinned agentgateway release to .tools/agentgateway and
# verifies it against the checksums below. The integration tests use it.
#
# To upgrade: change VERSION and the checksums (from the release page), copy
# the new ext_mcp.proto (see crates/tool-permit/proto/agentgateway/README.md),
# then run the integration tests.
set -euo pipefail

VERSION=1.6.0

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)         ASSET=agentgateway-linux-amd64
                        SHA256=496ed27e6a96b55a9ad7cabe5c2be7172511f44a3cb113e533d22bf93a7f079d ;;
  Linux-aarch64)        ASSET=agentgateway-linux-arm64
                        SHA256=b59ecac31103bb317d1377fd42b0cb25cd9a21f8c3f1d9ee14c3ff05f3f91abf ;;
  Darwin-arm64)         ASSET=agentgateway-darwin-arm64
                        SHA256=6cebe8bd57262edce23a65a376d2f5a27b97cdfef609740642edbe75e1e9c685 ;;
  *) echo "No pinned agentgateway build for $(uname -s)-$(uname -m)" >&2; exit 1 ;;
esac

sha256() {
  if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1
}

DIR="$(cd "$(dirname "$0")/.." && pwd)/.tools"
BIN="$DIR/agentgateway"
mkdir -p "$DIR"

if [[ -f "$BIN" && "$(sha256 "$BIN")" == "$SHA256" ]]; then
  echo "agentgateway $VERSION is already at $BIN"
  exit 0
fi

URL="https://github.com/agentgateway/agentgateway/releases/download/v$VERSION/$ASSET"
echo "Downloading $URL"
curl -fsSL --retry 3 -o "$BIN.tmp" "$URL"
ACTUAL="$(sha256 "$BIN.tmp")"
if [[ "$ACTUAL" != "$SHA256" ]]; then
  rm -f "$BIN.tmp"
  echo "Checksum mismatch for $ASSET: expected $SHA256, got $ACTUAL" >&2
  exit 1
fi
chmod +x "$BIN.tmp"
mv "$BIN.tmp" "$BIN"
echo "agentgateway $VERSION is at $BIN"
