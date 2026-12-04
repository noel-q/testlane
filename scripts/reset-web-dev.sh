#!/usr/bin/env bash
# Stop anything listening on :3000 and clear the Next.js build cache.
# Use when dev shows: Cannot find module './923.js' (stale webpack chunks in .next),
# or before a fresh standalone production start.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PORT="${TESTLANE_DEV_PORT:-3000}"

listen_pids() {
  lsof -nP -tiTCP:"${PORT}" -sTCP:LISTEN 2>/dev/null || true
}

echo "Stopping processes on port ${PORT}…"
if ! command -v lsof >/dev/null 2>&1; then
  echo "lsof not found; cannot stop port ${PORT}." >&2
  exit 1
fi

PIDS="$(listen_pids)"
if [ -z "${PIDS}" ]; then
  echo "Nothing listening on port ${PORT}."
else
  echo "Sending SIGTERM to: ${PIDS}"
  # shellcheck disable=SC2086
  kill ${PIDS} 2>/dev/null || true
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    PIDS="$(listen_pids)"
    [ -z "${PIDS}" ] && break
    sleep 0.3
  done
  PIDS="$(listen_pids)"
  if [ -n "${PIDS}" ]; then
    echo "Still listening; sending SIGKILL to: ${PIDS}"
    # shellcheck disable=SC2086
    kill -9 ${PIDS} 2>/dev/null || true
    sleep 0.5
  fi
  PIDS="$(listen_pids)"
  if [ -n "${PIDS}" ]; then
    echo "Failed to free port ${PORT}; still held by: ${PIDS}" >&2
    exit 1
  fi
  echo "Port ${PORT} is free."
fi

echo "Removing apps/web/.next…"
rm -rf "${ROOT}/apps/web/.next"

echo "Done. Dev: pnpm dev. Production-mode local: pnpm build, then serve"
echo "apps/web/.next/standalone (copy public/ and .next/static/ in first)."
