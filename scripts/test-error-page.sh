#!/usr/bin/env bash
# Verifies the fatal-error HTML stub page is served to browsers in BOTH
# config-error and degraded modes, while API clients (/api/*, Accept: json)
# keep getting JSON. Browsers should see a readable 503 page, not raw JSON.
set -u
cd "$(dirname "$0")/.."

PASS=0; FAIL=0
ok()   { echo "PASS: $1"; PASS=$((PASS+1)); }
bad()  { echo "FAIL: $1"; FAIL=$((FAIL+1)); }

assert_html_page() { # label  port
  local label="$1" port="$2"
  local body ct code
  body=$(curl -s -H 'Accept: text/html' "http://127.0.0.1:$port/")
  ct=$(curl  -s -o /dev/null -w '%{content_type}' -H 'Accept: text/html' "http://127.0.0.1:$port/")
  code=$(curl -s -o /dev/null -w '%{http_code}'  -H 'Accept: text/html' "http://127.0.0.1:$port/")
  [[ "$code" == "503" ]]              && ok "$label: GET / (html) -> 503"          || bad "$label: GET / (html) -> $code (want 503)"
  [[ "$ct" == text/html* ]]           && ok "$label: GET / (html) -> text/html"    || bad "$label: GET / (html) -> ct=$ct"
  echo "$body" | grep -q 'Сервис временно не работает' && ok "$label: html contains title" || bad "$label: html missing title"
  echo "$body" | grep -q '<html'                       && ok "$label: html is a document"   || bad "$label: html not a document"
}

assert_json_api() { # label port path expected-substr
  local label="$1" port="$2" path="$3" want="$4"
  local body code ct
  body=$(curl -s -H 'Accept: application/json' "http://127.0.0.1:$port$path")
  code=$(curl -s -o /dev/null -w '%{http_code}'  -H 'Accept: application/json' "http://127.0.0.1:$port$path")
  ct=$(curl  -s -o /dev/null -w '%{content_type}' -H 'Accept: application/json' "http://127.0.0.1:$port$path")
  [[ "$code" == "503" ]]              && ok "$label: $path (json) -> 503" || bad "$label: $path (json) -> $code"
  [[ "$ct" == application/json* ]]    && ok "$label: $path (json) -> json" || bad "$label: $path (json) -> ct=$ct"
  echo "$body" | grep -q "$want"      && ok "$label: $path json has $want" || bad "$label: $path json missing $want"
}

assert_200_json() { # label port path
  local label="$1" port="$2" path="$3"
  local code ct
  code=$(curl -s -o /dev/null -w '%{http_code}'  "http://127.0.0.1:$port$path")
  ct=$(curl  -s -o /dev/null -w '%{content_type}' "http://127.0.0.1:$port$path")
  [[ "$code" == "200" ]]              && ok "$label: $path -> 200" || bad "$label: $path -> $code"
  [[ "$ct" == application/json* ]]    && ok "$label: $path -> json" || bad "$label: $path -> ct=$ct"
}

wait_up() { # port
  for _ in $(seq 1 60); do
    curl -s -o /dev/null "http://127.0.0.1:$1/api/v1/health" 2>/dev/null && return 0
    sleep 0.25
  done
  return 1
}

############################ config-error mode (invalid env)
CE_PORT=9878
LOG=/tmp/mss-errpage-ce.log; : > "$LOG"
# HOST set to an EXTERNAL hostname (exactly what Amvera injects) to verify the
# bind-to-0.0.0.0 fix: the stub must still come up and serve, not crash with
# EADDRNOTAVAIL. curl targets 127.0.0.1 (covered by the 0.0.0.0 bind).
env -i NODE_ENV=development PORT="$CE_PORT" HOST=mss-g-diakonov.msk1.amvera.tech \
  PATH="${PATH:-/usr/local/bin:/usr/bin:/bin}" HOME="${HOME:-/tmp}" \
  node dist/entry.js >"$LOG" 2>&1 &
CE_PID=$!
if wait_up "$CE_PORT"; then
  assert_html_page "config-error" "$CE_PORT"
  # html must mention a missing env field so the user knows what to fix
  curl -s -H 'Accept: text/html' "http://127.0.0.1:$CE_PORT/" | grep -q 'PG_USER' \
    && ok "config-error: html lists missing field PG_USER" \
    || bad "config-error: html missing PG_USER"
  assert_json_api  "config-error" "$CE_PORT" "/" "CONFIG_INVALID"
  assert_200_json  "config-error" "$CE_PORT" "/api/v1/health"
  assert_json_api  "config-error" "$CE_PORT" "/api/v1/health/ready" "CONFIG_INVALID"
else
  bad "config-error: listener did not come up"
fi
kill "$CE_PID" 2>/dev/null || true; wait "$CE_PID" 2>/dev/null || true

############################ degraded mode (valid env, PG down)
DG_PORT=9879
export NODE_ENV=development PORT="$DG_PORT" HOST=127.0.0.1 LOG_LEVEL=info LOG_PRETTY=false
export PG_HOST=127.0.0.1 PG_PORT=5432 PG_DATABASE=mss PG_USER=mss PG_PASSWORD=mss PG_CONNECTION_TIMEOUT_MS=2000
export ENCRYPTION_KEY=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
export JWT_SECRET=dev-jwt-secret-0123456789abcdef JWT_REFRESH_SECRET=dev-refresh-secret-0123456789
export ADMIN_EMAIL=admin@example.com ADMIN_PASSWORD=secret12345
export SQLITE_DIR=/tmp/mss-errpage-sqlite BACKUP_DIR=/tmp/mss-errpage-backups
rm -rf /tmp/mss-errpage-sqlite /tmp/mss-errpage-backups
LOG=/tmp/mss-errpage-dg.log; : > "$LOG"
node dist/entry.js >"$LOG" 2>&1 &
DG_PID=$!
if wait_up "$DG_PORT"; then
  assert_html_page "degraded" "$DG_PORT"
  curl -s -H 'Accept: text/html' "http://127.0.0.1:$DG_PORT/" | grep -q 'DB_UNREACHABLE' \
    && ok "degraded: html shows code DB_UNREACHABLE" \
    || bad "degraded: html missing DB_UNREACHABLE"
  assert_json_api  "degraded" "$DG_PORT" "/api/v1/foo" "fatal"
  assert_200_json  "degraded" "$DG_PORT" "/api/v1/health"
else
  bad "degraded: listener did not come up"
fi
kill "$DG_PID" 2>/dev/null || true; wait "$DG_PID" 2>/dev/null || true

echo
echo "=== RESULT: $PASS passed, $FAIL failed ==="
[[ "$FAIL" == 0 ]]
