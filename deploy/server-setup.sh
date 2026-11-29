#!/usr/bin/env bash
# =============================================================================
# Aiko API — one-time server bootstrap (Ubuntu 24.04+/26.04, run as root)
#
# Installs: Node.js 24, PostgreSQL, Redis (or Valkey), Nginx, Certbot, UFW, swap
# Creates : postgres db/user, password-protected redis, a `deploy` user for
#           GitHub Actions, a systemd service for the API, the production .env,
#           and an Nginx site for API_DOMAIN (with Socket.IO WebSockets).
#           The admin frontend is hosted elsewhere (Render).
#
# Usage:
#   EMAIL=you@example.com bash server-setup.sh
#   (override the domain with API_DOMAIN=... if needed)
#
# API_DOMAIN needs an A record pointing at this server BEFORE running, or the
# HTTPS step is skipped (just rerun the script once DNS has propagated).
#
# Safe to re-run: existing passwords are reused from /root/aiko-credentials.env
# and an existing .env is never overwritten.
# =============================================================================
set -euo pipefail

APP_NAME="aiko-api"
APP_DIR="/var/www/${APP_NAME}"
APP_PORT="${APP_PORT:-3000}"
DEPLOY_USER="deploy"
DB_NAME="aiko"
DB_USER="aiko"
NODE_MAJOR="24"
API_DOMAIN="${API_DOMAIN:-api.nuriq.tech}"
EMAIL="${EMAIL:-}"
CREDS_FILE="/root/aiko-credentials.env"

log()  { printf '\n\033[1;32m==> %s\033[0m\n' "$*"; }
warn() { printf '\n\033[1;33m[warn] %s\033[0m\n' "$*"; }

[[ $EUID -eq 0 ]] || { echo "Run as root"; exit 1; }
export DEBIAN_FRONTEND=noninteractive

# --------------------------------------------------------------- secrets ----
if [[ -f "$CREDS_FILE" ]]; then
  log "Reusing existing credentials from $CREDS_FILE"
  # shellcheck disable=SC1090
  source "$CREDS_FILE"
fi
DB_PASSWORD="${DB_PASSWORD:-$(openssl rand -hex 24)}"
REDIS_PASSWORD="${REDIS_PASSWORD:-$(openssl rand -hex 24)}"
JWT_SECRET="${JWT_SECRET:-$(openssl rand -hex 48)}"
umask 077
cat > "$CREDS_FILE" <<EOF
DB_PASSWORD=${DB_PASSWORD}
REDIS_PASSWORD=${REDIS_PASSWORD}
JWT_SECRET=${JWT_SECRET}
EOF
umask 022

SERVER_IP="$(hostname -I | awk '{print $1}')"

# ------------------------------------------------------------ base system ----
log "Updating system packages"
apt-get update -y
apt-get upgrade -y
apt-get install -y curl ca-certificates gnupg git ufw nginx openssl rsync tar

# ------------------------------------------------------------------- swap ----
# npm ci on a small VPS can run out of memory without it.
if ! swapon --show | grep -q .; then
  log "Creating 2G swap file"
  fallocate -l 2G /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=2048
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

# ---------------------------------------------------------------- node.js ----
if ! command -v node >/dev/null || [[ "$(node -v | cut -d. -f1 | tr -d v)" != "$NODE_MAJOR" ]]; then
  log "Installing Node.js ${NODE_MAJOR}"
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash -
  apt-get install -y nodejs
fi
node -v && npm -v

# ------------------------------------------------------------- postgresql ----
log "Installing PostgreSQL"
apt-get install -y postgresql postgresql-contrib
systemctl enable --now postgresql

log "Creating database '${DB_NAME}' and role '${DB_USER}'"
sudo -u postgres psql -v ON_ERROR_STOP=1 <<SQL
DO \$\$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${DB_USER}') THEN
    CREATE ROLE ${DB_USER} LOGIN PASSWORD '${DB_PASSWORD}';
  ELSE
    ALTER ROLE ${DB_USER} WITH LOGIN PASSWORD '${DB_PASSWORD}';
  END IF;
END
\$\$;
SQL
if ! sudo -u postgres psql -tAc "SELECT 1 FROM pg_database WHERE datname='${DB_NAME}'" | grep -q 1; then
  sudo -u postgres createdb -O "$DB_USER" "$DB_NAME"
fi
sudo -u postgres psql -v ON_ERROR_STOP=1 -d "$DB_NAME" \
  -c "ALTER SCHEMA public OWNER TO ${DB_USER};" \
  -c "GRANT ALL PRIVILEGES ON DATABASE ${DB_NAME} TO ${DB_USER};"
# PostgreSQL listens on localhost only by default — leave it that way.

# ------------------------------------------------------------------ redis ----
log "Installing Redis"
if apt-cache show redis-server >/dev/null 2>&1; then
  apt-get install -y redis-server
  REDIS_SERVICE="redis-server"; REDIS_CONF_DIR="/etc/redis"; REDIS_MAIN_CONF="/etc/redis/redis.conf"
else
  warn "redis-server package not found, installing Valkey (Redis-compatible)"
  apt-get install -y valkey-server
  REDIS_SERVICE="valkey-server"; REDIS_CONF_DIR="/etc/valkey"; REDIS_MAIN_CONF="/etc/valkey/valkey.conf"
fi

# Overrides live in their own file, included last so they win.
cat > "${REDIS_CONF_DIR}/aiko.conf" <<EOF
bind 127.0.0.1 -::1
protected-mode yes
port 6379
requirepass ${REDIS_PASSWORD}
supervised systemd
# BullMQ requires noeviction — evicting keys silently loses jobs.
maxmemory-policy noeviction
appendonly yes
appendfsync everysec
EOF
chmod 640 "${REDIS_CONF_DIR}/aiko.conf"
chown root:"$(stat -c %G "$REDIS_MAIN_CONF")" "${REDIS_CONF_DIR}/aiko.conf"
grep -q "include ${REDIS_CONF_DIR}/aiko.conf" "$REDIS_MAIN_CONF" \
  || echo "include ${REDIS_CONF_DIR}/aiko.conf" >> "$REDIS_MAIN_CONF"
systemctl enable "$REDIS_SERVICE"
systemctl restart "$REDIS_SERVICE"
sleep 1
REDISCLI="$(command -v redis-cli || command -v valkey-cli)"
"$REDISCLI" -a "$REDIS_PASSWORD" --no-auth-warning ping | grep -q PONG \
  && echo "Redis OK" || { echo "Redis did not respond"; exit 1; }

# ------------------------------------------------------------ deploy user ----
log "Creating '${DEPLOY_USER}' user and SSH key for GitHub Actions"
id "$DEPLOY_USER" >/dev/null 2>&1 || adduser --disabled-password --gecos "" "$DEPLOY_USER"
usermod -aG systemd-journal "$DEPLOY_USER"   # lets deploys print app logs on failure
DEPLOY_HOME="$(getent passwd "$DEPLOY_USER" | cut -d: -f6)"
install -d -m 700 -o "$DEPLOY_USER" -g "$DEPLOY_USER" "${DEPLOY_HOME}/.ssh"
KEY="${DEPLOY_HOME}/.ssh/github_actions"
if [[ ! -f "$KEY" ]]; then
  sudo -u "$DEPLOY_USER" ssh-keygen -t ed25519 -N "" -C "github-actions@${APP_NAME}" -f "$KEY" >/dev/null
fi
touch "${DEPLOY_HOME}/.ssh/authorized_keys"
grep -qF "$(cat "${KEY}.pub")" "${DEPLOY_HOME}/.ssh/authorized_keys" \
  || cat "${KEY}.pub" >> "${DEPLOY_HOME}/.ssh/authorized_keys"
chown -R "$DEPLOY_USER:$DEPLOY_USER" "${DEPLOY_HOME}/.ssh"
chmod 600 "${DEPLOY_HOME}/.ssh/authorized_keys"

# Let the deploy user restart only this service, and run the two fixed OSRM
# commands (root-owned script installed below, no free arguments) — nothing else.
SYSTEMCTL="$(command -v systemctl)"
OSRM_CMD="/usr/local/sbin/aiko-osrm"
cat > /etc/sudoers.d/${APP_NAME} <<EOF
${DEPLOY_USER} ALL=(root) NOPASSWD: ${SYSTEMCTL} restart ${APP_NAME}, ${SYSTEMCTL} status ${APP_NAME}, ${SYSTEMCTL} is-active ${APP_NAME}, ${OSRM_CMD} ensure, ${OSRM_CMD} install
EOF
chmod 440 /etc/sudoers.d/${APP_NAME}
visudo -cf /etc/sudoers.d/${APP_NAME}

# --------------------------------------------------------- app directories ----
log "Preparing ${APP_DIR}"
install -d -o "$DEPLOY_USER" -g "$DEPLOY_USER" \
  "$APP_DIR" "$APP_DIR/releases" "$APP_DIR/shared" "$APP_DIR/shared/uploads"

PUBLIC_BASE_URL="https://${API_DOMAIN}"

ENV_FILE="$APP_DIR/shared/.env"
if [[ ! -f "$ENV_FILE" ]]; then
  log "Writing ${ENV_FILE}"
  cat > "$ENV_FILE" <<EOF
# ---- generated by server-setup.sh on $(date -u +%F) ----
NODE_ENV=production
PORT=${APP_PORT}
PUBLIC_BASE_URL=${PUBLIC_BASE_URL}
# Unset = any origin may call the API. To lock it to the admin on Render:
# CORS_ORIGIN=https://your-admin.onrender.com,https://api.admin.nuriq.tech

DATABASE_URL=postgresql://${DB_USER}:${DB_PASSWORD}@127.0.0.1:5432/${DB_NAME}?schema=public
REDIS_URL=redis://:${REDIS_PASSWORD}@127.0.0.1:6379
JWT_SECRET=${JWT_SECRET}

STORAGE_PROVIDER=LOCAL
UPLOAD_DIR=${APP_DIR}/shared/uploads

# ---- FILL THESE IN (see .env.example in the repo for every option) ----
FIREBASE_PROJECT_ID=
FIREBASE_CLIENT_EMAIL=
FIREBASE_PRIVATE_KEY=""
GOOGLE_MAPS_API_KEY=
EOF
else
  warn "${ENV_FILE} already exists, leaving it untouched"
fi
chown "$DEPLOY_USER:$DEPLOY_USER" "$ENV_FILE"
chmod 600 "$ENV_FILE"

# ---------------------------------------------------- road routing (OSRM) ----
# The routing data is built by GitHub Actions (.github/workflows/osrm.yml), not
# here — the build needs more RAM than this server should spare. This server
# only runs the small router. Each deploy asks `aiko-osrm ensure`; when no
# router is running yet, the workflow builds the data, uploads it to
# ${APP_DIR}/osrm-upload/ and calls `aiko-osrm install`.
log "Road routing (OSRM): Docker and the aiko-osrm helper"
command -v docker >/dev/null 2>&1 || apt-get install -y docker.io
systemctl enable --now docker
install -d -o "$DEPLOY_USER" -g "$DEPLOY_USER" "$APP_DIR/osrm-upload"
rm -f /etc/cron.d/aiko-osrm   # the weekly refresh is a scheduled workflow now

# Root-owned and not writable by the deploy user: sudo lets the deploy user run
# exactly `aiko-osrm ensure` and `aiko-osrm install`, so this file must be the
# only thing deciding what those do. Re-run this setup script to update it.
cat > "$OSRM_CMD" <<'OSRM_SCRIPT'
#!/usr/bin/env bash
# aiko-osrm — runs the road router for the Aiko API. Installed by server-setup.sh.
#   aiko-osrm ensure   Router healthy? Done. Built data present? Start it.
#                      Otherwise report that data is needed.
#   aiko-osrm install  Install data uploaded by GitHub Actions to the fixed
#                      upload path, switch to it, roll back if it fails.
# The last line of output is always OSRM_STATUS=<state> for the workflow.
set -euo pipefail

APP_NAME="aiko-api"
APP_DIR="/var/www/${APP_NAME}"
ENV_FILE="${APP_DIR}/shared/.env"
UPLOAD="${APP_DIR}/osrm-upload/osrm-data.tgz"
OSRM_DIR="/opt/osrm"
CONTAINER="aiko-osrm"
PORT=5000
TEST_URL="http://127.0.0.1:${PORT}/route/v1/driving/6.5444,9.5836;6.5232,9.6421?overview=false"
# Only official OSRM images may be started, whatever the upload says.
IMAGE_RE='^ghcr\.io/project-osrm/osrm-backend:v[0-9]+(\.[0-9]+)*$'
# Only these plain files may be in an upload.
ENTRY_RE='^(region\.osrm(\.[a-z_]+)?|osrm-image\.txt)$'

status() { echo "OSRM_STATUS=$1"; exit "${2:-0}"; }
fail() { echo "error: $*" >&2; status failed 1; }

[[ $EUID -eq 0 ]] || fail "must run as root (sudo)"

exec 9>/run/aiko-osrm.lock
flock -n 9 || status busy

healthy() { curl -fs --max-time 5 "$TEST_URL" 2>/dev/null | grep -q '"code":"Ok"'; }

wait_healthy() {
  for _ in $(seq 1 45); do
    healthy && return 0
    sleep 2
  done
  return 1
}

has_data() { [[ -f "$1/region.osrm.partition" && -f "$1/osrm-image.txt" ]]; }

start_router() {
  local image
  image="$(head -n1 "$OSRM_DIR/live/osrm-image.txt")"
  [[ "$image" =~ $IMAGE_RE ]] || fail "unexpected image '$image'"
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  docker run -d --name "$CONTAINER" --restart unless-stopped \
    -p "127.0.0.1:${PORT}:5000" -v "$OSRM_DIR/live:/data:ro" \
    "$image" osrm-routed --algorithm mld --max-table-size 200 /data/region.osrm >/dev/null
  wait_healthy
}

# Point the API at the router once, the first time it is healthy.
use_in_api() {
  if [[ -f "$ENV_FILE" ]] && ! grep -q '^OSRM_URL=' "$ENV_FILE"; then
    printf '\n# Road routing: the local OSRM router (managed by aiko-osrm)\nOSRM_URL=http://127.0.0.1:%s\n' "$PORT" >> "$ENV_FILE"
    systemctl restart "$APP_NAME" || true
    echo "Set OSRM_URL in the API .env and restarted the API"
  fi
}

case "${1:-}" in
  ensure)
    if healthy; then use_in_api; status running; fi
    if has_data "$OSRM_DIR/live"; then
      echo "Router not answering; starting it from the installed data"
      if start_router; then use_in_api; status running; fi
      echo "The installed data would not start; it will be rebuilt"
    fi
    status needs-data
    ;;

  install)
    [[ -f "$UPLOAD" ]] || fail "no upload at $UPLOAD"

    # Plain files with known names only: no paths, links or devices.
    # GNU tar -tv: perms owner/group size date time name
    while read -r perms _ _ _ _ name; do
      [[ "$perms" == -* ]] || fail "upload contains a non-regular entry: $name"
      [[ "$name" =~ $ENTRY_RE ]] || fail "upload contains an unexpected file: $name"
    done < <(tar -tvzf "$UPLOAD")

    rm -rf "$OSRM_DIR/next"
    install -d "$OSRM_DIR/next"
    tar -xzf "$UPLOAD" -C "$OSRM_DIR/next" --no-same-owner --no-same-permissions
    has_data "$OSRM_DIR/next" || fail "upload is missing routing files"
    image="$(head -n1 "$OSRM_DIR/next/osrm-image.txt")"
    [[ "$image" =~ $IMAGE_RE ]] || fail "unexpected image '$image'"
    docker pull -q "$image" >/dev/null

    rm -rf "$OSRM_DIR/previous"
    [[ -d "$OSRM_DIR/live" ]] && mv "$OSRM_DIR/live" "$OSRM_DIR/previous"
    mv "$OSRM_DIR/next" "$OSRM_DIR/live"

    if start_router; then
      rm -rf "$OSRM_DIR/previous"
      rm -f "$UPLOAD"
      use_in_api
      status installed
    fi

    echo "New data did not come up; rolling back" >&2
    rm -rf "$OSRM_DIR/failed"
    mv "$OSRM_DIR/live" "$OSRM_DIR/failed"
    if [[ -d "$OSRM_DIR/previous" ]]; then
      mv "$OSRM_DIR/previous" "$OSRM_DIR/live"
      start_router || true
    fi
    fail "install failed (kept at $OSRM_DIR/failed for inspection)"
    ;;

  *)
    echo "usage: aiko-osrm ensure|install" >&2
    status failed 2
    ;;
esac
OSRM_SCRIPT
chown root:root "$OSRM_CMD"
chmod 755 "$OSRM_CMD"

# ---------------------------------------------------------- systemd unit ----
log "Installing systemd service '${APP_NAME}'"
cat > /etc/systemd/system/${APP_NAME}.service <<EOF
[Unit]
Description=Aiko API (NestJS)
After=network-online.target postgresql.service ${REDIS_SERVICE}.service
Wants=network-online.target

[Service]
Type=simple
User=${DEPLOY_USER}
Group=${DEPLOY_USER}
WorkingDirectory=${APP_DIR}/current
Environment=NODE_ENV=production
ExecStart=$(command -v node) dist/main.js
Restart=always
RestartSec=5
LimitNOFILE=65535
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable ${APP_NAME}   # first start happens on the first deploy

# ------------------------------------------------------------------ nginx ----
log "Configuring Nginx"

# Shared proxy settings (WebSocket upgrade for Socket.IO included).
cat > /etc/nginx/snippets/aiko-proxy.conf <<EOF
proxy_pass http://127.0.0.1:${APP_PORT};
proxy_http_version 1.1;
proxy_set_header Upgrade \$http_upgrade;
proxy_set_header Connection \$connection_upgrade;
proxy_set_header Host \$host;
proxy_set_header X-Real-IP \$remote_addr;
proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
proxy_set_header X-Forwarded-Proto \$scheme;
proxy_read_timeout 300s;   # long-lived Socket.IO connections
proxy_send_timeout 300s;
EOF

cat > /etc/nginx/conf.d/aiko-upgrade-map.conf <<'EOF'
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}
EOF

# --- API: api.nuriq.tech -> NestJS
cat > /etc/nginx/sites-available/${APP_NAME} <<EOF
server {
    listen 80;
    listen [::]:80;
    server_name ${API_DOMAIN};

    client_max_body_size 25M;

    location / {
        include snippets/aiko-proxy.conf;
    }
}
EOF

ln -sfn /etc/nginx/sites-available/${APP_NAME} /etc/nginx/sites-enabled/${APP_NAME}
rm -f /etc/nginx/sites-enabled/default
nginx -t
systemctl enable --now nginx
systemctl reload nginx

# --------------------------------------------------------------- firewall ----
log "Configuring UFW firewall"
for p in $(sshd -T 2>/dev/null | awk '/^port /{print $2}'); do ufw allow "${p}/tcp"; done
ufw allow OpenSSH || true
ufw allow 'Nginx Full'
ufw --force enable

# -------------------------------------------------------------------- tls ----
# Runs on every setup run: on a rerun it re-applies the existing certificate to
# the freshly rewritten Nginx configs instead of requesting a new one.
log "HTTPS certificates (Let's Encrypt)"
apt-get install -y certbot python3-certbot-nginx
if [[ -n "$EMAIL" ]]; then CERT_ACCOUNT=(-m "$EMAIL"); else CERT_ACCOUNT=(--register-unsafely-without-email); fi
certbot --nginx -d "$API_DOMAIN" --non-interactive --agree-tos "${CERT_ACCOUNT[@]}" \
  --redirect --keep-until-expiring \
  || warn "HTTPS for ${API_DOMAIN} failed. Point its A record at ${SERVER_IP}, wait for DNS, then rerun this script."
# certbot installs a systemd timer that renews certificates automatically.

# ---------------------------------------------------------------- summary ----
SSH_PORT="$(sshd -T 2>/dev/null | awk '/^port /{print $2; exit}')"; SSH_PORT="${SSH_PORT:-22}"
# Public IP (hostname -I can return a private one on some VPSes).
PUBLIC_IP="$(curl -4 -fsS --max-time 5 https://ifconfig.me 2>/dev/null || echo "$SERVER_IP")"
SERVER_IP="$PUBLIC_IP"
# Built straight from the host key file, no network scan needed.
if [[ "$SSH_PORT" == "22" ]]; then KH_HOST="$SERVER_IP"; else KH_HOST="[$SERVER_IP]:$SSH_PORT"; fi
KNOWN_HOSTS="${KH_HOST} $(cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub)"

SUMMARY=/root/aiko-setup-summary.txt
umask 077
cat > "$SUMMARY" <<EOF
============================================================================
 AIKO API SERVER READY
============================================================================

 PostgreSQL
   host/port : 127.0.0.1:5432 (local only)
   database  : ${DB_NAME}
   user      : ${DB_USER}
   password  : ${DB_PASSWORD}
   URL       : postgresql://${DB_USER}:${DB_PASSWORD}@127.0.0.1:5432/${DB_NAME}?schema=public

 Redis (${REDIS_SERVICE})
   host/port : 127.0.0.1:6379 (local only)
   password  : ${REDIS_PASSWORD}
   URL       : redis://:${REDIS_PASSWORD}@127.0.0.1:6379

 JWT_SECRET  : ${JWT_SECRET}

 App
   env file  : ${ENV_FILE}   <-- add Firebase / Google keys here
   service   : systemctl status ${APP_NAME} | journalctl -u ${APP_NAME} -f
   API       : https://${API_DOMAIN}

----------------------------------------------------------------------------
 GITHUB SECRETS (aiko-api repo -> Settings -> Secrets and variables -> Actions)
----------------------------------------------------------------------------
 DEPLOY_HOST        = ${SERVER_IP}
 DEPLOY_PORT        = ${SSH_PORT}
 DEPLOY_USER        = ${DEPLOY_USER}
 DEPLOY_KNOWN_HOSTS = ${KNOWN_HOSTS}
 DEPLOY_SSH_KEY     = (everything below, including the BEGIN/END lines)
$(cat "$KEY")
============================================================================
 Saved to ${SUMMARY} (root-only). Delete it once you have copied everything.
============================================================================
EOF
umask 022
cat "$SUMMARY"
