#!/usr/bin/env bash
# ============================================================
#  mss — entrypoint for Amvera / PM2 / plain node
#  - builds the frontend if dist/frontend is missing
#  - starts the single Node.js process (dist/entry.js)
#
#  Migrations are NOT run separately here: dist/entry.js -> main() applies
#  them inline (applyMigrations). Running migrate.js here too would (a) double
#  the work and (b) abort start.sh on invalid env, since migrate.js imports
#  config and exits on validation failure. entry.js instead serves config
#  errors over HTTP (config-error degraded mode) so the container stays alive.
# ============================================================
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"

# Suppress the noisy `punycode` deprecation (DEP0040) emitted by transitive
# deps under Node 21+. Only DeprecationWarnings are silenced; genuine errors and
# other warnings still surface. `npm run dev` does not set this so devs still
# see deprecations during local development.
export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--no-deprecation"

echo "[start] NODE_ENV=${NODE_ENV:-development}"

# 1) Build frontend on first boot if the bundle is missing
if [ ! -d dist/frontend ]; then
  echo "[start] frontend bundle missing — building..."
  npm run build:frontend
fi

# 2) Launch (migrations run inline inside the process via applyMigrations)
if [ "${USE_PM2:-false}" = "true" ]; then
  pm2-runtime start pm2.config.cjs --env "${NODE_ENV:-production}"
else
  exec node dist/entry.js
fi
