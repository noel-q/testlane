#!/usr/bin/env bash
# Wait until the testlane-mysql container accepts connections.
set -euo pipefail

MAX_ATTEMPTS="${1:-60}"
SLEEP_SECS="${2:-2}"

# BUG-195: this waits for the local Docker MySQL only. Skip it (exit 0) where that can't apply, so
# `pnpm db:migrate` also works inside the migrator image: a DATABASE_URL in the environment that
# points at another host, or no Docker CLI at all. Only the host is ever printed.
DB_URL="${DATABASE_URL:-}"
if [[ -n "$DB_URL" ]]; then
  DB_HOST="${DB_URL#*://}"   # drop the scheme
  DB_HOST="${DB_HOST##*@}"   # drop user:password@ when present
  DB_HOST="${DB_HOST%%/*}"   # drop /database and anything after
  DB_HOST="${DB_HOST%%\?*}"  # drop a query string
  DB_HOST="${DB_HOST%:*}"    # drop :port
  if [[ -n "$DB_HOST" && "$DB_HOST" != "127.0.0.1" && "$DB_HOST" != "localhost" ]]; then
    echo "DATABASE_URL points at $DB_HOST, not local Docker; skipping the local MySQL wait."
    exit 0
  fi
fi
if ! command -v docker >/dev/null 2>&1; then
  echo "No Docker CLI here; skipping the local MySQL wait."
  exit 0
fi

echo "Waiting for MySQL (up to $((MAX_ATTEMPTS * SLEEP_SECS))s)…"

for ((i = 1; i <= MAX_ATTEMPTS; i++)); do
  if docker compose exec -T mysql mysqladmin ping -h 127.0.0.1 -u testlane -ptestlane --silent 2>/dev/null; then
    echo "MySQL is ready."
    exit 0
  fi
  printf '.'
  sleep "$SLEEP_SECS"
done

echo ""
echo "MySQL did not become ready in time."
echo "Check: docker compose ps"
echo "Logs:  docker compose logs mysql"
exit 1
