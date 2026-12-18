#!/usr/bin/env bash
# For a systemd install (deploy/install.sh): builds the server and web app
# here, ships them to the machine and restarts the service.
#   deploy/deploy.sh root@<machine-ip>
set -euo pipefail
TARGET=${1:?usage: deploy.sh root@<container-ip>}
ROOT=$(cd "$(dirname "$0")/.." && pwd)

(cd "$ROOT/server" && npm ci && npm test && npm run build)
(cd "$ROOT/web" && npm ci && npm test && npm run build)
# tar over ssh, so the dev machine needs nothing beyond ssh.
ssh "$TARGET" 'rm -rf /opt/tcal/server/dist && mkdir -p /opt/tcal/server /opt/tcal/web'
tar -C "$ROOT/server" -cf - dist package.json package-lock.json | ssh "$TARGET" 'tar -C /opt/tcal/server -xf -'
tar -C "$ROOT/web/dist" -cf - . | ssh "$TARGET" 'rm -rf /opt/tcal/web/* && tar -C /opt/tcal/web -xf -'
ssh "$TARGET" 'cd /opt/tcal/server && (command -v make >/dev/null || apt-get install -yq build-essential python3) && npm ci --omit=dev --no-audit --no-fund && chown -R root:root /opt/tcal && systemctl restart tcal && sleep 2 && curl -fsS http://127.0.0.1:3000/health && echo'
