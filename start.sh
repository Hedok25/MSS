#!/usr/bin/env bash
# ============================================================
#  mss — entrypoint for Amvera / PM2 / plain node
#  - applies migrations
#  - builds the frontend if dist/frontend is missing
#  - starts the single Node.js process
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

# 1) Migrate the primary database (idempotent)
echo "[start] applying migrations..."
node dist/database/migrate.js || { echo "[start] migration failed"; exit 1; }

# 2) Build frontend on first boot if the bundle is missing
if [ ! -d dist/frontend ]; then
  echo "[start] frontend bundle missing — building..."
  npm run build:frontend
fi

# 3) Launch
if [ "${USE_PM2:-false}" = "true" ]; then
  pm2-runtime start pm2.config.cjs --env "${NODE_ENV:-production}"
else
  exec node dist/index.js
fi
