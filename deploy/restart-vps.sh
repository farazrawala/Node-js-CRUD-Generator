#!/bin/bash
# Run on the VPS as the cPanel user (kaprabazar) after every deploy (called by GitHub Actions over SSH).
# Installs production deps and (re)starts the app under PM2.
set -u

APP_DIR="${APP_DIR:-$HOME/public_html/domains/pos-admin.ordershub.pk}"
APP_NAME="${APP_NAME:-pos-admin}"
export PATH="/usr/local/bin:/usr/bin:$PATH"

cd "$APP_DIR" || { echo "APP_DIR not found: $APP_DIR"; exit 1; }
echo "=== $APP_NAME deploy $(date -u +%Y-%m-%dT%H:%M:%SZ) in $APP_DIR ==="

if [ ! -f .env ]; then
  echo "ERROR: $APP_DIR/.env is missing. Create it once on the server (see deploy/README-deploy.txt)."
  exit 1
fi

mkdir -p uploads logs   # excluded from rsync; Apache serves /uploads straight from disk

if [ -f package-lock.json ]; then
  npm ci --omit=dev || { echo "WARNING: npm ci failed - restarting with existing node_modules"; }
else
  npm install --omit=dev || { echo "WARNING: npm install failed - restarting with existing node_modules"; }
fi

if pm2 describe "$APP_NAME" >/dev/null 2>&1; then
  pm2 restart "$APP_NAME" --update-env
else
  pm2 start index.js --name "$APP_NAME" --time
fi
pm2 save

sleep 5
echo "=== pm2 status ==="
pm2 describe "$APP_NAME" | grep -E 'status|uptime|restarts|script path' || pm2 list

PORT_VAL="$(grep -E '^PORT=' .env | tail -1 | cut -d= -f2 | tr -d '\r\"' )"
curl -fsS -m 15 "http://127.0.0.1:${PORT_VAL:-8000}/health" >/dev/null \
  && echo "health: OK" || echo "WARNING: /health not reachable yet (check: pm2 logs $APP_NAME)"
echo "=== deploy complete ==="
