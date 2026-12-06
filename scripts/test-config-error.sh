#!/usr/bin/env bash
# Verifies config-error degraded mode: with an INVALID environment (missing the
# required vars, exactly like the Amvera failure), the process must NOT exit.
# Instead it starts a minimal HTTP server that returns the config validation
# error (503) on every request, and /api/v1/health reports 200 config_error so
# a liveness probe keeps the container alive instead of crash-looping.
set -u
cd "$(dirname "$0")/.."

PORT=9877
LOG=/tmp/mss-config-error-test.log
: > "$LOG"

# env -i clears inherited env so the required vars are genuinely absent
# (PG_USER, PG_PASSWORD, ENCRYPTION_KEY, JWT_SECRET, JWT_REFRESH_SECRET,
#  ADMIN_EMAIL, ADMIN_PASSWORD, PG_DATABASE).
env -i NODE_ENV=development PORT="$PORT" HOST=127.0.0.1 \
  PATH="${PATH:-/usr/local/bin:/usr/bin:/bin}" HOME="${HOME:-/tmp}" \
  node dist/entry.js >"$LOG" 2>&1 &
NODE_PID=$!

UP=no
for _ in $(seq 1 40); do
  if curl -s -o /dev/null "http://127.0.0.1:$PORT/api/v1/health" 2>/dev/null; then UP=yes; break; fi
  sleep 0.25
done
echo "listener up (process did NOT exit): $UP"

echo "=== GET / (expect 503 + CONFIG_INVALID JSON) ==="
curl -s -w "\nHTTP %{http_code}\n" "http://127.0.0.1:$PORT/"
echo
echo "=== GET /api/v1/health (expect 200 config_error) ==="
curl -s -w "\nHTTP %{http_code}\n" "http://127.0.0.1:$PORT/api/v1/health"
echo
echo "=== GET /api/v1/health/ready (expect 503) ==="
curl -s -w "\nHTTP %{http_code}\n" "http://127.0.0.1:$PORT/api/v1/health/ready"
echo
echo "=== server log ==="
cat "$LOG"

kill "$NODE_PID" 2>/dev/null || true
wait "$NODE_PID" 2>/dev/null || true
echo "=== done ==="
