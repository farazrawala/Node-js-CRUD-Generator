#!/bin/bash
# Pull-based deploy: run by cron on the VPS as the cPanel user (kaprabazar), every minute.
# Fetches origin/main; if there is a new commit it syncs the code into the app dir
# (the cPanel docroot) and runs deploy/restart-vps.sh (npm ci + pm2 restart).
# No inbound SSH from GitHub needed.
#
#   * 1 * * * *  -> see deploy/README-deploy.txt / the cron line in the setup steps.
#
# Everything lives in main() and the file ends with `main; exit`, so bash has parsed the whole
# script before git replaces it mid-run.

main() {
  set -euo pipefail
  export PATH="/usr/local/bin:/usr/bin:$PATH"

  REPO_URL="${REPO_URL:-https://github.com/farazrawala/Node-js-CRUD-Generator.git}"
  BRANCH="${BRANCH:-main}"
  SRC_DIR="${SRC_DIR:-$HOME/apps/pos-admin-src}"
  APP_DIR="${APP_DIR:-$HOME/public_html/domains/pos-admin.ordershub.pk}"
  STATE_FILE="${STATE_FILE:-$HOME/.pos-admin-deployed-sha}"
  LOCK_FILE="${LOCK_FILE:-$HOME/.pos-admin-deploy.lock}"

  # one run at a time
  exec 9>"$LOCK_FILE"
  flock -n 9 || exit 0

  mkdir -p "$(dirname "$SRC_DIR")"
  if [ ! -d "$SRC_DIR/.git" ]; then
    git clone --quiet --depth 1 --branch "$BRANCH" "$REPO_URL" "$SRC_DIR"
  fi

  cd "$SRC_DIR"
  git fetch --quiet --depth 1 origin "$BRANCH"
  REMOTE_SHA="$(git rev-parse FETCH_HEAD)"
  DEPLOYED_SHA="$(cat "$STATE_FILE" 2>/dev/null || true)"

  if [ "$REMOTE_SHA" = "$DEPLOYED_SHA" ] && [ "${FORCE:-0}" != "1" ]; then
    exit 0
  fi

  echo "=== $(date -u +%Y-%m-%dT%H:%M:%SZ) deploying ${REMOTE_SHA:0:7} (was ${DEPLOYED_SHA:0:7}) ==="
  git reset --quiet --hard FETCH_HEAD

  # Version stamp for /health and /api/version
  VERSION="$(node -p "require('./package.json').version" 2>/dev/null || echo 0.0.0)"
  SHORT="${REMOTE_SHA:0:7}"
  cat > deploy/build-info.json <<EOF
{
  "deployVersion": "${VERSION}",
  "deployNumber": 0,
  "gitCommit": "${REMOTE_SHA}",
  "gitCommitShort": "${SHORT}",
  "gitBranch": "${BRANCH}",
  "deployedAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "buildLabel": "v${VERSION}-${SHORT}",
  "workflowRunId": "pull-deploy"
}
EOF

  mkdir -p "$APP_DIR"
  rsync -a --delete \
    --exclude=.git --exclude=.github \
    --exclude=node_modules \
    --exclude='.env' --exclude='.env.*' \
    --exclude=uploads --exclude=logs --exclude=data \
    --exclude=.well-known --exclude=cgi-bin \
    "$SRC_DIR"/ "$APP_DIR"/
  cp "$SRC_DIR/deploy/htaccess-vps" "$APP_DIR/.htaccess"

  APP_DIR="$APP_DIR" bash "$APP_DIR/deploy/restart-vps.sh"

  echo "$REMOTE_SHA" > "$STATE_FILE"
  echo "=== done ${SHORT} ==="
}

main "$@"; exit
