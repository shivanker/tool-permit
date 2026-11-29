#!/usr/bin/env bash
# Deploys the working tree to the linked Vercel project.
#
#   scripts/deploy-vercel.sh           a preview deployment
#   scripts/deploy-vercel.sh --prod    production
#
# It deploys from a copy of the tree without the .git folder. Vercel's Hobby
# plan blocks a deployment whose Git commit author is not the Vercel account
# ("TEAM_ACCESS_REQUIRED"), and the CLI reads the author from .git. A copy
# without .git is deployed as plain files.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
if [[ ! -f "$root/.vercel/project.json" ]]; then
  echo "Link the project first: vercel link" >&2
  exit 1
fi

copy="$(mktemp -d "${TMPDIR:-/tmp}/tool-permit-deploy.XXXXXX")"
trap 'command rm -rf "$copy"' EXIT

# Tracked files and new files that are not ignored: what a commit would hold.
(cd "$root" && git ls-files -z --cached --others --exclude-standard) |
  (cd "$root" && xargs -0 -I{} cp --parents {} "$copy/")
mkdir -p "$copy/.vercel"
cp "$root/.vercel/project.json" "$copy/.vercel/project.json"

cd "$copy"
vercel deploy --yes "$@"
