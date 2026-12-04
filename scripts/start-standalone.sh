#!/usr/bin/env bash
# Serve the Next.js standalone production build (output: 'standalone').
# Run `pnpm build` first. Copies public/ and .next/static/ idempotently.
#
# This script is a local/ops convenience — it is NOT the production entrypoint.
# Production runs `node apps/web/server.js` (Dockerfile CMD) with env injected by
# ECS (the infrastructure config), not from a sourced .env file.
# This script never echoes or logs .env contents.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WEB="$ROOT/apps/web"
DEST="$WEB/.next/standalone/apps/web"
SERVER="$DEST/server.js"

if [[ -f "$ROOT/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$ROOT/.env"
  set +a
fi

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "error: DATABASE_URL is unset after loading environment." >&2
  echo "  Local: create $ROOT/.env (see .env.example) with DATABASE_URL." >&2
  echo "  Production: inject DATABASE_URL via ECS task definition (the infrastructure config);" >&2
  echo "  this script is not the production entrypoint (Dockerfile CMD is node apps/web/server.js)." >&2
  exit 1
fi

if [[ ! -f "$SERVER" ]]; then
  echo "error: standalone server not found at $SERVER — run pnpm build first" >&2
  exit 1
fi

mkdir -p "$DEST/public" "$DEST/.next/static"
cp -R "$WEB/public/." "$DEST/public/"
cp -R "$WEB/.next/static/." "$DEST/.next/static/"

export PORT="${PORT:-3000}"
# Bind address for Next's server.js, from our own variable: bash sets HOSTNAME to the machine name itself, so
# ${HOSTNAME:-…} never fell back and the server bound to that name, or failed to resolve it (WI-79).
export HOSTNAME="${TESTLANE_BIND_HOST:-0.0.0.0}"
exec node "$SERVER"
