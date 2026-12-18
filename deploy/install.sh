#!/usr/bin/env bash
# Installs TCal as a systemd service on a Debian or Ubuntu machine (a VM, an
# LXC container or bare metal), with Node 22. Safe to run again: an existing
# /etc/tcal.env is never overwritten.
#   ssh root@<machine> 'bash -s' < deploy/install.sh
#   ssh root@<machine> 'PROXY_IP=192.168.1.5 INSTALL_CLOUDFLARED=1 bash -s' < deploy/install.sh
# Then ship the app with deploy/deploy.sh. Docker is the simpler route for
# most people: see docs/self-hosting.md.
#
# PROXY_IP             reverse proxy on another machine (IP or CIDR, comma
#                      separated): its forwarded headers are trusted and no
#                      other client may connect.
# INSTALL_CLOUDFLARED  1 to install cloudflared here as well.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
PROXY_IP=${PROXY_IP:-}
INSTALL_CLOUDFLARED=${INSTALL_CLOUDFLARED:-0}

apt-get update -q
apt-get install -yq curl ca-certificates gnupg sqlite3 build-essential python3

# Node.js 22 (NodeSource)
if ! node -v 2>/dev/null | grep -q '^v22'; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -yq nodejs
fi

# cloudflared (optional)
if [ "$INSTALL_CLOUDFLARED" = 1 ] && ! command -v cloudflared >/dev/null; then
  mkdir -p --mode=0755 /usr/share/keyrings
  curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg > /usr/share/keyrings/cloudflare-main.gpg
  echo "deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main" > /etc/apt/sources.list.d/cloudflared.list
  apt-get update -q && apt-get install -yq cloudflared
fi

# Service user and folders
id tcal >/dev/null 2>&1 || useradd --system --home /opt/tcal --shell /usr/sbin/nologin tcal
mkdir -p /opt/tcal/server /var/lib/tcal
chown -R tcal:tcal /var/lib/tcal
if [ ! -f /etc/tcal.env ]; then
  {
    echo "TCAL_DB=/var/lib/tcal/tcal.db"
    echo "TCAL_BACKUP_DIR=/var/lib/tcal/backups"
    echo "TCAL_PORT=3000"
    echo "TCAL_HOST=0.0.0.0"
    if [ -n "$PROXY_IP" ]; then
      echo "# The reverse proxy: its forwarded headers are trusted and nothing else may connect."
      echo "TCAL_TRUSTED_PROXIES=$PROXY_IP"
      echo "TCAL_ALLOW_ONLY=$PROXY_IP"
    else
      echo "# TCAL_TRUSTED_PROXIES=<proxy IP>   (see docs/self-hosting.md#configuration)"
      echo "# TCAL_ALLOW_ONLY=<proxy IP>"
    fi
    echo "# TCAL_TZ=America/New_York"
    echo "NODE_ENV=production"
  } > /etc/tcal.env
fi

cat > /etc/systemd/system/tcal.service <<'UNIT'
[Unit]
Description=TCal personal calendar
After=network-online.target
Wants=network-online.target

[Service]
User=tcal
Group=tcal
EnvironmentFile=/etc/tcal.env
WorkingDirectory=/opt/tcal/server
ExecStart=/usr/bin/node dist/main.js
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/var/lib/tcal
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
UNIT
# Owner commands: tcal setup-code | reset-mfa | reset-password
cat > /usr/local/bin/tcal <<'CLI'
#!/bin/sh
set -a; . /etc/tcal.env; set +a
cd /opt/tcal/server && exec runuser -u tcal -- node dist/cli.js "$@"
CLI
chmod 755 /usr/local/bin/tcal
grep -q 'TCAL_ORIGIN=' /etc/tcal.env || echo '# TCAL_ORIGIN=https://calendar.example.com   (needed for passkeys and Claude)' >> /etc/tcal.env

systemctl daemon-reload
systemctl enable tcal >/dev/null

echo "install done; next: deploy/deploy.sh root@<this machine> from a checkout of the repo"
