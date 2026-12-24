#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "$0")"
if ! command -v node >/dev/null 2>&1 || ! node -e 'process.exit(+process.versions.node.split(".")[0] < 24 ? 1 : 0)'; then
  echo 'Deployment requires Node.js 24+.' >&2
  exit 1
fi
exec node scripts/deploy.mjs "$@"
