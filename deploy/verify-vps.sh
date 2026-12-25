#!/bin/bash
# Confirm the VPS is running the commit that GitHub Actions just deployed.
# Called as a single SSH command so appleboy/ssh-action cannot break multiline bash.
set -u

APP_DIR="${APP_DIR:-$HOME/public_html/domains/pos-admin.ordershub.pk}"
APP_NAME="${APP_NAME:-pos-admin}"
EXPECTED_COMMIT="${EXPECTED_COMMIT:-}"
API_BASE="${API_BASE_URL:-https://pos-admin.ordershub.pk}"
TRIES="${VERIFY_TRIES:-18}"
SLEEP_SECS="${VERIFY_SLEEP_SECS:-5}"

for v in 22 20 18; do
  [ -d "/opt/alt/alt-nodejs${v}/root/usr/bin" ] && PATH="/opt/alt/alt-nodejs${v}/root/usr/bin:$PATH"
  [ -d "/opt/cpanel/ea-nodejs${v}/bin" ] && PATH="/opt/cpanel/ea-nodejs${v}/bin:$PATH"
done
export PATH="$APP_DIR/node_modules/.bin:$HOME/.npm-global/bin:$HOME/bin:/usr/local/bin:/usr/bin:$PATH"

fail() {
  echo "ERROR: $*"
  echo "=== pm2 status ==="
  if command -v pm2 >/dev/null 2>&1; then
    pm2 describe "$APP_NAME" | grep -E 'status|uptime|restarts|script path|error log' || pm2 list || true
    echo "=== last pm2 error log ==="
    pm2 logs "$APP_NAME" --err --lines 40 --nostream || true
  else
    echo "pm2 is not on PATH"
  fi
  exit 1
}

if [ -z "$EXPECTED_COMMIT" ]; then
  fail "EXPECTED_COMMIT is empty"
fi

if [ ! -d "$APP_DIR" ]; then
  fail "APP_DIR not found: $APP_DIR"
fi

if ! command -v node >/dev/null 2>&1; then
  fail "node is not on PATH for user $(whoami)"
fi

if ! command -v curl >/dev/null 2>&1; then
  fail "curl is not on PATH"
fi

PORT_VAL="8000"
if [ -f "$APP_DIR/.env" ]; then
  PORT_LINE="$(grep -E '^PORT=' "$APP_DIR/.env" | tail -1 || true)"
  if [ -n "$PORT_LINE" ]; then
    PORT_VAL="$(printf '%s' "$PORT_LINE" | cut -d= -f2- | tr -d '\r\"[:space:]')"
  fi
fi
PORT_VAL="${PORT_VAL:-8000}"

parse_commit() {
  printf '%s' "$1" | node -e '
    let raw = "";
    process.stdin.on("data", (chunk) => { raw += chunk; });
    process.stdin.on("end", () => {
      try {
        const body = JSON.parse(raw);
        const commit = body && body.version && body.version.gitCommit
          ? String(body.version.gitCommit)
          : "";
        process.stdout.write(commit);
      } catch (err) {
        process.stderr.write(String(err && err.message ? err.message : err) + "\n");
        process.exit(2);
      }
    });
  '
}

echo "=== verify $APP_NAME commit ${EXPECTED_COMMIT:0:7} on port $PORT_VAL ==="

LOCAL_BODY=""
LOCAL_COMMIT=""
LOCAL_ERR=""
for i in $(seq 1 "$TRIES"); do
  CURL_OUT="$(mktemp)"
  HTTP_CODE="$(curl -sS -m 10 -o "$CURL_OUT" -w '%{http_code}' "http://127.0.0.1:${PORT_VAL}/health" || true)"
  LOCAL_BODY="$(cat "$CURL_OUT" 2>/dev/null || true)"
  rm -f "$CURL_OUT"

  if [ "$HTTP_CODE" = "200" ] && [ -n "$LOCAL_BODY" ]; then
    if LOCAL_COMMIT="$(parse_commit "$LOCAL_BODY")"; then
      echo "[$i/$TRIES] local /health commit=${LOCAL_COMMIT:0:7}"
      if [ "$LOCAL_COMMIT" = "$EXPECTED_COMMIT" ]; then
        break
      fi
      LOCAL_ERR="local /health commit is '${LOCAL_COMMIT:-missing}', expected $EXPECTED_COMMIT"
    else
      LOCAL_ERR="local /health returned non-JSON (HTTP $HTTP_CODE): ${LOCAL_BODY:0:300}"
      LOCAL_COMMIT=""
    fi
  else
    LOCAL_ERR="local /health failed (HTTP ${HTTP_CODE:-none}): ${LOCAL_BODY:-connection failed}"
    echo "[$i/$TRIES] $LOCAL_ERR"
  fi

  if [ "$i" -eq "$TRIES" ]; then
    fail "$LOCAL_ERR"
  fi
  sleep "$SLEEP_SECS"
done

echo "OK: Node is running $EXPECTED_COMMIT on port $PORT_VAL"

PUBLIC_BODY=""
PUBLIC_COMMIT=""
PUBLIC_ERR=""
for i in $(seq 1 "$TRIES"); do
  CURL_OUT="$(mktemp)"
  HTTP_CODE="$(curl -sS -m 15 -o "$CURL_OUT" -w '%{http_code}' "${API_BASE%/}/health" || true)"
  PUBLIC_BODY="$(cat "$CURL_OUT" 2>/dev/null || true)"
  rm -f "$CURL_OUT"

  if [ "$HTTP_CODE" = "200" ] && [ -n "$PUBLIC_BODY" ]; then
    if PUBLIC_COMMIT="$(parse_commit "$PUBLIC_BODY")"; then
      echo "[$i/$TRIES] public ${API_BASE%/}/health commit=${PUBLIC_COMMIT:0:7}"
      if [ "$PUBLIC_COMMIT" = "$EXPECTED_COMMIT" ]; then
        echo "OK: public ${API_BASE%/}/health is serving $EXPECTED_COMMIT"
        exit 0
      fi
      PUBLIC_ERR="public /health commit is '${PUBLIC_COMMIT:-missing}', expected $EXPECTED_COMMIT"
    else
      PUBLIC_ERR="public /health returned non-JSON (HTTP $HTTP_CODE): ${PUBLIC_BODY:0:300}"
    fi
  else
    PUBLIC_ERR="public ${API_BASE%/}/health failed (HTTP ${HTTP_CODE:-none}): ${PUBLIC_BODY:0:300}"
    echo "[$i/$TRIES] $PUBLIC_ERR"
  fi

  if [ "$i" -eq "$TRIES" ]; then
    fail "$PUBLIC_ERR"
  fi
  sleep "$SLEEP_SECS"
done
