#!/usr/bin/env bash
# Creates a Debian 13 LXC container "calendar" on a Proxmox VE host for TCal.
# Run on the host:
#   ssh root@<proxmox> 'bash -s' < deploy/create-container.sh -- 192.168.1.50/24 192.168.1.1
#   ssh root@<proxmox> 'CTID=120 CT_STORAGE=local-lvm bash -s' < deploy/create-container.sh -- dhcp
# Arguments: IP/CIDR (or "dhcp") and, for a static IP, the gateway.
# Settings (environment): CTID (default: next free id), CT_HOSTNAME, CT_STORAGE
# (default local-lvm), TEMPLATE_STORAGE, CT_BRIDGE.
set -euo pipefail

CTID=${CTID:-$(pvesh get /cluster/nextid)}
HOSTNAME=${CT_HOSTNAME:-calendar}
STORAGE=${CT_STORAGE:-local-lvm}
TEMPLATE_STORAGE=${TEMPLATE_STORAGE:-local}
BRIDGE=${CT_BRIDGE:-vmbr0}
IP=${1:-dhcp}
GW=${2:-}

if pct status "$CTID" >/dev/null 2>&1; then
  echo "container $CTID already exists; not touching it" >&2
  exit 1
fi

pveam update >/dev/null
TEMPLATE=$(pveam available --section system | awk '{print $2}' | grep -E '^debian-13-standard_.*amd64' | sort -V | tail -1)
[ -n "$TEMPLATE" ] || { echo "no Debian 13 template found" >&2; exit 1; }
if ! pveam list "$TEMPLATE_STORAGE" | grep -q "$TEMPLATE"; then
  pveam download "$TEMPLATE_STORAGE" "$TEMPLATE"
fi

NET="name=eth0,bridge=$BRIDGE,ip=$IP"
[ "$IP" != "dhcp" ] && [ -n "$GW" ] && NET="$NET,gw=$GW"

pct create "$CTID" "$TEMPLATE_STORAGE:vztmpl/$TEMPLATE" \
  --hostname "$HOSTNAME" \
  --unprivileged 1 \
  --features nesting=1 \
  --cores 1 --memory 1024 --swap 512 \
  --rootfs "$STORAGE:8" \
  --net0 "$NET" \
  --onboot 1 \
  --ssh-public-keys /root/.ssh/authorized_keys \
  --description "TCal personal calendar (https://github.com/Tecknich/TCal)"

pct start "$CTID"
sleep 5
pct exec "$CTID" -- bash -c 'until ping -c1 -W1 deb.debian.org >/dev/null 2>&1; do sleep 1; done'
echo "container $CTID is up:"
pct exec "$CTID" -- hostname -I
