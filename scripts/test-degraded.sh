#!/usr/bin/env bash
# Verifies degraded mode: with PG unreachable, the migrations stage fails and
# the process must stay alive and serve the startup error over HTTP (503).
set -u
cd "$(dirname "$0")/.."

export NODE_ENV=development
export PORT=9876 HOST=127.0.0.1
export LOG_LEVEL=info LOG_PRETTY=false
export PG_HOST=127.0.0.1 PG_PORT=5432
export PG_DATABASE=mss PG_USER=mss PG_PASSWORD=mss
export PG_CONNECTION_TIMEOUT_MS=2000
export ENCRYPTION_KEY=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
export JWT_SECRET=dev-jwt-secret-0123456789abcdef
export JWT_REFRESH_SECRET=dev-refresh-secret-0123456789
export ADMIN_EMAIL=admin@example.com ADMIN_PASSWORD=secret12345
export SQLITE_DIR=/tmp/mss-test-sqlite BACKUP_DIR=/tmp/mss-test-backups
rm -rf /tmp/mss-test-sqlite /tmp/mss-test-backups

LOG=/tmp/mss-degraded-test.log
: > "$LOG"
node dist/entry.js >"$LOG" 2>&1 &
NODE_PID=$!

# Wait for the degraded listener (PG connect fails in ~1s, then listener binds).
UP=no
for _ in $(seq 1 60); do
  if curl -s -o /dev/null http://127.0.0.1:9876/api/v1/health 2>/dev/null; then UP=yes; break; fi
  sleep 0.25
done
echo "listener up: $UP"

echo "=== GET / (expect 503 + error JSON) ==="
curl -s -w "\nHTTP %{http_code}\n" http://127.0.0.1:9876/
echo
echo "=== GET /api/v1/health (expect 200 degraded) ==="
curl -s -w "\nHTTP %{http_code}\n" http://127.0.0.1:9876/api/v1/health
echo
echo "=== GET /api/v1/health/ready (expect 503) ==="
curl -s -w "\nHTTP %{http_code}\n" http://127.0.0.1:9876/api/v1/health/ready
echo
echo "=== GET /api/v1/seller/foo (expect 503) ==="
curl -s -w "\nHTTP %{http_code}\n" http://127.0.0.1:9876/api/v1/seller/foo
echo
echo "=== server log ==="
cat "$LOG"

kill "$NODE_PID" 2>/dev/null || true
wait "$NODE_PID" 2>/dev/null || true
echo "=== process exited; test done ==="
