#!/bin/bash
# Run on the VPS as the cPanel user (kaprabazar) after every deploy (called by GitHub Actions over SSH).
# Installs production deps and (re)starts the app under PM2.
set -u

APP_DIR="${APP_DIR:-$HOME/public_html/domains/pos-admin.ordershub.pk}"
APP_NAME="${APP_NAME:-pos-admin}"

# cPanel EA / alt Node.js, then user-level npm bins
for v in 22 20 18; do
  [ -d "/opt/alt/alt-nodejs${v}/root/usr/bin" ] && PATH="/opt/alt/alt-nodejs${v}/root/usr/bin:$PATH"
  [ -d "/opt/cpanel/ea-nodejs${v}/bin" ] && PATH="/opt/cpanel/ea-nodejs${v}/bin:$PATH"
done
export PATH="$APP_DIR/node_modules/.bin:$HOME/.npm-global/bin:$HOME/bin:/usr/local/bin:/usr/bin:$PATH"

cd "$APP_DIR" || { echo "APP_DIR not found: $APP_DIR"; exit 1; }
echo "=== $APP_NAME deploy $(date -u +%Y-%m-%dT%H:%M:%SZ) in $APP_DIR ==="

if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: node is not installed or not on PATH for user $(whoami)."
  echo "In WHM/cPanel enable Node.js for this account, or install Node 22, then re-run the workflow."
  exit 1
fi
echo "node $(node -v)  npm $(npm -v 2>/dev/null || echo missing)"

if [ ! -f .env ]; then
  echo "ERROR: $APP_DIR/.env is missing."
  echo "Create it once in cPanel File Manager (copy deploy/env.vps.example). Deploys never overwrite .env."
  exit 1
fi

mkdir -p uploads logs   # excluded from rsync; Apache serves /uploads straight from disk

if [ -f package-lock.json ]; then
  npm ci --omit=dev || { echo "WARNING: npm ci failed - restarting with existing node_modules"; }
else
  npm install --omit=dev || { echo "WARNING: npm install failed - restarting with existing node_modules"; }
fi

if ! command -v pm2 >/dev/null 2>&1; then
  echo "pm2 not found - installing for this user"
  npm install -g pm2 || npm install pm2
  export PATH="$APP_DIR/node_modules/.bin:$HOME/.npm-global/bin:$PATH"
fi

if ! command -v pm2 >/dev/null 2>&1; then
  echo "ERROR: pm2 is still not available. Run: npm install -g pm2"
  exit 1
fi

if pm2 describe "$APP_NAME" >/dev/null 2>&1; then
  pm2 restart "$APP_NAME" --update-env
else
  pm2 start index.js --name "$APP_NAME" --time
fi
pm2 save || true

echo "=== pm2 status ==="
pm2 describe "$APP_NAME" | grep -E 'status|uptime|restarts|script path' || pm2 list

PORT_VAL="8000"
PORT_LINE="$(grep -E '^PORT=' .env | tail -1 || true)"
if [ -n "$PORT_LINE" ]; then
  PORT_VAL="$(printf '%s' "$PORT_LINE" | cut -d= -f2- | tr -d '\r\"[:space:]')"
fi
PORT_VAL="${PORT_VAL:-8000}"

echo "=== waiting for local /health on port $PORT_VAL ==="
HEALTH_OK=0
for i in $(seq 1 18); do
  if curl -fsS -m 10 "http://127.0.0.1:${PORT_VAL}/health" >/dev/null; then
    echo "health: OK (attempt $i)"
    HEALTH_OK=1
    break
  fi
  echo "health: not ready yet (attempt $i)"
  sleep 5
done

if [ "$HEALTH_OK" != "1" ]; then
  echo "ERROR: /health did not become ready on port $PORT_VAL"
  pm2 logs "$APP_NAME" --err --lines 40 --nostream || true
  exit 1
fi
echo "=== deploy complete ==="
