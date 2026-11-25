#!/usr/bin/env bash
# install-service.sh — make BLNQ reboot-proof (run with sudo):
#   sudo bash install-service.sh
#
# Installs a production blnq.service (API/hub) that:
#   - reads secrets from /etc/default/blnq-api (created once, with generated SESSION_SECRET)
#   - Restart=always (survives crashes) + enabled (survives reboot)
#   - un-masks the old blnq-api.service and takes over cleanly
# Also installs the volunteer keep-alive timer. Idempotent: re-running is safe.
set -euo pipefail

UNIT_DIR=/etc/systemd/system
ENV_FILE=/etc/default/blnq-api
SRC_DIR="$(cd "$(dirname "$0")" && pwd)"
APP_DIR=/var/www/vhosts/blnq.org/public_html
NODE_BIN="$(command -v node)"
[[ -x "$NODE_BIN" ]] || NODE_BIN=/usr/bin/node

[[ $EUID -eq 0 ]] || { echo "run with sudo"; exit 1; }
echo "==> installing BLNQ service (node: $NODE_BIN)"

# 1. env file with real secrets (only created once; never clobbered)
if [[ ! -f "$ENV_FILE" ]]; then
  echo "==> creating $ENV_FILE with generated secrets"
  SESSION="$(openssl rand -hex 32)"
  PG_PW="${PG_PASSWORD:-postgres}"
  umask 077
  cat > "$ENV_FILE" <<EOF
PORT=3099
HOST=0.0.0.0
PG_HOST=localhost
PG_PORT=5432
PG_DATABASE=postgres
PG_USER=postgres
PG_PASSWORD=${PG_PW}
NODE_ENV=production
SESSION_SECRET=${SESSION}
# set BLNQ_ADMIN_TOKEN to enable /api/control + hub self-keepalive
BLNQ_ADMIN_TOKEN=
BLNQ_KEEPALIVE_AGENT=0
BLNQ_AGENT_USER=${SUDO_USER:-asher}
EOF
  chmod 600 "$ENV_FILE"
  echo "   ⚠  edit $ENV_FILE to set PG_PASSWORD if it isn't 'postgres', and add BLNQ_ADMIN_TOKEN"
else
  echo "==> keeping existing $ENV_FILE"
fi

# sanity: prod config FATALs without these
grep -q '^SESSION_SECRET=.\{32,\}' "$ENV_FILE" || { echo "!! SESSION_SECRET missing/short in $ENV_FILE"; exit 1; }
grep -qE '^PG_PASSWORD=..+'        "$ENV_FILE" || { echo "!! PG_PASSWORD empty in $ENV_FILE"; exit 1; }

# 2. install the unit (templating in the real node path)
sed "s#^ExecStart=.*#ExecStart=${NODE_BIN} server.js#" "$SRC_DIR/blnq.service" > "$UNIT_DIR/blnq.service"

# 3. volunteer keep-alive units for the invoking user (5-min respawn check)
KA_USER="${SUDO_USER:-asher}"
KA_HOME="$(getent passwd "$KA_USER" | cut -d: -f6)"
BLNQ_BIN="$KA_HOME/.local/bin/blnq"
[[ -x "$BLNQ_BIN" ]] || BLNQ_BIN="/usr/local/bin/blnq"
if [[ -x "$BLNQ_BIN" ]]; then
  cat > "$UNIT_DIR/blnq-keepalive.service" <<EOF
[Unit]
Description=BLNQ volunteer keep-alive check (user ${KA_USER})
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
User=${KA_USER}
Environment=HOME=${KA_HOME}
ExecStart=${BLNQ_BIN} keepalive run
EOF
  cat > "$UNIT_DIR/blnq-keepalive.timer" <<'EOF'
[Unit]
Description=BLNQ keep-alive check every 5 minutes

[Timer]
OnBootSec=30
OnUnitActiveSec=5min
AccuracySec=1min

[Install]
WantedBy=timers.target
EOF
  echo "==> installed volunteer keep-alive units (user: $KA_USER)"
else
  echo "   (no blnq CLI found for $KA_USER — skipping volunteer keep-alive units;"
  echo "    install it with: curl -sSL https://blnq.org/install.sh | bash  ·  then: blnq keepalive on)"
fi

# 3. stop the old masked unit + any manual server holding :3099
systemctl unmask blnq-api.service 2>/dev/null || true
systemctl stop blnq-api.service 2>/dev/null || true
if command -v ss >/dev/null; then
  PID="$(ss -tlnp 2>/dev/null | grep ':3099 ' | grep -oP 'pid=\K[0-9]+' | head -1 || true)"
  if [[ -n "$PID" ]] && ! systemctl is-active --quiet blnq.service 2>/dev/null; then
    echo "==> stopping manual server on :3099 (pid $PID)"
    kill "$PID" 2>/dev/null || true; sleep 1
  fi
fi

systemctl daemon-reload
systemctl enable blnq.service
systemctl restart blnq.service
systemctl enable --now blnq-keepalive.timer 2>/dev/null || true

sleep 3
if systemctl is-active --quiet blnq.service; then
  echo "==> ✅ blnq.service is up and enabled (will survive reboot + crashes)"
  echo "   status: systemctl status blnq.service"
  echo "   logs:   journalctl -u blnq -f"
  echo "   hub:    curl -s localhost:3099/api/health"
else
  echo "!! blnq.service failed to start — recent logs:"
  journalctl -u blnq -n 25 --no-pager || true
  exit 1
fi
