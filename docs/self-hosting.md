# Hosting TCal yourself

TCal is one small Node process with one SQLite file. It serves the web app,
the REST API and the Claude (MCP) endpoint on a single port. Run it with
Docker (easiest) or as a systemd service.

- [Quick start with Docker](#quick-start-with-docker)
- [HTTPS and reaching it from anywhere](#https-and-reaching-it-from-anywhere)
- [Configuration](#configuration)
- [Owner commands and lockouts](#owner-commands-and-lockouts)
- [Backups and updates](#backups-and-updates)
- [Connecting Claude](#connecting-claude)
- [Without Docker (systemd, Proxmox LXC)](#without-docker-systemd-proxmox-lxc)

## Quick start with Docker

You need Docker with the Compose plugin, on Linux (x86-64 or ARM, so a
Raspberry Pi works), macOS or Windows.

```sh
git clone https://github.com/Tecknich/TCal.git tcal
cd tcal
cp .env.example .env        # set TCAL_TZ; the rest can wait
docker compose up -d --build
docker compose logs tcal | grep "setup code"
```

Open <http://localhost:3000> (or `http://<machine-ip>:3000`). The first-run
screen asks for the one-time setup code from the log (or from
`docker compose exec tcal tcal setup-code`) and then the password. After that,
add a passkey or an authenticator app in Settings and keep the recovery codes
somewhere safe.

Data lives in the Docker volume `tcal_tcal-data` (`/data` in the container):
the database and 14 nightly snapshots.

Plain HTTP is fine for trying it on one machine. For anything else, put HTTPS
in front: browsers only allow passkeys on HTTPS (or `localhost`), the sign-in
cookie is marked secure only over HTTPS, and your password should not cross a
network in the clear.

## HTTPS and reaching it from anywhere

Pick one. Each sets `TCAL_ORIGIN` to the address people will type, which
passkeys and the Claude connector need.

### A. Cloudflare Tunnel (no open ports, works away from home)

Needs a domain on Cloudflare (free plan is fine).

1. Cloudflare dashboard → Zero Trust → Networks → Tunnels → Create a tunnel
   (cloudflared). Copy its token.
2. Add a public hostname, e.g. `calendar.example.com`, with service
   `http://tcal:3000`.
3. In `.env`:
   ```sh
   TCAL_ORIGIN=https://calendar.example.com
   TUNNEL_TOKEN=<the token>
   TCAL_BIND=127.0.0.1
   ```
4. `docker compose --profile tunnel up -d`

`TCAL_BIND=127.0.0.1` keeps port 3000 off your network, so the tunnel is the
only way in. The calendar has its own login; you don't need Cloudflare Access
in front of it (and Access would block the Claude connector and the iPhone
app).

### B. Caddy with a Let's Encrypt certificate

Needs a domain whose DNS points at this machine, with ports 80 and 443
reachable from the internet (forward them on your router).

```sh
TCAL_ORIGIN=https://calendar.example.com
TCAL_DOMAIN=calendar.example.com
TCAL_BIND=127.0.0.1
```

`docker compose --profile caddy up -d`. Caddy gets and renews the
certificate by itself. The Caddyfile is [docker/Caddyfile](../docker/Caddyfile).

### C. A reverse proxy you already run

nginx, Traefik, Caddy, Nginx Proxy Manager and so on: proxy your hostname to
`http://<this machine>:3000` and pass the usual `X-Forwarded-For` and
`X-Forwarded-Proto` headers. Then tell TCal which address the proxy connects
from, so it trusts those headers (for sign-in rate limits and secure
cookies) and refuses everyone else:

```sh
TCAL_ORIGIN=https://calendar.example.com
TCAL_TRUSTED_PROXIES=192.168.1.5     # the proxy's IP (or a CIDR range)
TCAL_ALLOW_ONLY=192.168.1.5
```

If the proxy is another container, join it to the `tcal_tcal` network with
a fixed address in `172.30.80.2`–`172.30.80.127` and list that address.

### D. Home network only

Any of the above with a hostname that only resolves at home, or a VPN such as
Tailscale or WireGuard to reach your home network. Without HTTPS, passkeys
won't work; the password and authenticator app still do.

## Configuration

All settings are environment variables. With Docker, put them in `.env`;
the compose file passes them through.

| Variable | Default | What it does |
| - | - | - |
| `TCAL_ORIGIN` | from the request | The public address, e.g. `https://calendar.example.com`. Needed for passkeys and for connecting Claude (OAuth). Several, comma separated, if you use more than one address; the first is used for Claude. |
| `TCAL_TZ` | the system zone (`UTC` in Docker) | Time zone for new calendars, as an IANA name. Changeable in Settings. |
| `TCAL_TRUSTED_PROXIES` | Docker: the bundled Caddy and cloudflared | IPs or CIDR ranges whose `X-Forwarded-*` headers are believed. Localhost is always trusted. |
| `TCAL_ALLOW_ONLY` | everyone | IPs or CIDR ranges that may connect at all (plus localhost). Set it to your proxy. |
| `TCAL_CORS_ORIGINS` | | Extra browser origins that may call the API with a token. |
| `TCAL_PORT` / `TCAL_HOST` | `3000` / `127.0.0.1` (`0.0.0.0` in Docker) | Where the server listens. |
| `TCAL_DB` | `./data/tcal.db` (`/data/tcal.db` in Docker) | The SQLite file. |
| `TCAL_BACKUP_DIR` | next to the database, `backups/` | Nightly snapshots, 14 kept. |
| `TCAL_WEB_DIR` | `../web/dist` or `../web` | The built web app. |

Docker Compose only:

| Variable | Default | What it does |
| - | - | - |
| `TCAL_HTTP_PORT` | `3000` | Port on the host. |
| `TCAL_BIND` | `0.0.0.0` | Host interface for that port. `127.0.0.1` when a proxy or tunnel is the way in. |
| `TCAL_DOMAIN` | | Hostname for the `caddy` profile. |
| `TUNNEL_TOKEN` | | Tunnel token for the `tunnel` profile. |

## Owner commands and lockouts

There is one owner and one password, no accounts. From the machine that runs
TCal:

| Docker | systemd install | |
| - | - | - |
| `docker compose exec tcal tcal setup-code` | `tcal setup-code` | The first-run code (only before a password is set). |
| `docker compose exec tcal tcal reset-mfa` | `tcal reset-mfa` | Remove passkeys, authenticator app and recovery codes. |
| `docker compose exec -it tcal tcal reset-password` | `tcal reset-password` | Set a new password; signs out every device. |

## Backups and updates

TCal snapshots the database every night into `/data/backups` (14 kept). Copy
them somewhere else now and then:

```sh
docker compose cp tcal:/data/backups ./tcal-backups
```

Settings → Export also downloads everything as an `.ics` file.

To restore a snapshot:

```sh
docker compose stop tcal
docker run --rm -v tcal_tcal-data:/data -v "$PWD/tcal-backups:/restore:ro" alpine \
  sh -c 'cp /restore/tcal-2026-12-17.db /data/tcal.db && rm -f /data/tcal.db-wal /data/tcal.db-shm && chown 1000:1000 /data/tcal.db'
docker compose start tcal
```

To update:

```sh
git pull
docker compose up -d --build
```

The database is upgraded in place on start. Take a copy of the backups
first if you want to be able to go back.

## Connecting Claude

TCal has an MCP endpoint at `/mcp` so Claude can read and change your
calendar. It needs `TCAL_ORIGIN` set and the calendar reachable from the
internet (option A or B above).

1. claude.ai → Customize → Connectors → Add custom connector. URL
   `https://calendar.example.com/mcp`, nothing else.
2. Connect. Claude opens the calendar's sign-in, then an approval page:
   choose "See and change" or "Only see", then Allow. The connection shows up
   in Settings → API tokens, where you can revoke it.
3. Claude Code: `claude mcp add --transport http calendar
   https://calendar.example.com/mcp` and sign in with `/mcp`, or create a
   token in Settings → API tokens and add
   `--header "Authorization: Bearer <token>"`.

## Without Docker (systemd, Proxmox LXC)

The `deploy/` scripts install TCal as a systemd service on Debian or Ubuntu,
for example in a Proxmox LXC container. Run them from a checkout on your own
computer, which needs Node 22 and SSH access as root to the target.

```sh
# Optional, on a Proxmox VE host: a Debian 13 container (next free id, DHCP)
ssh root@<proxmox> 'bash -s' < deploy/create-container.sh -- dhcp

# Node 22, the tcal user and service, /etc/tcal.env, the `tcal` command.
# PROXY_IP: your reverse proxy, if it runs on another machine.
ssh root@<machine> 'PROXY_IP=192.168.1.5 bash -s' < deploy/install.sh

# Build, test and ship this checkout; run again to update.
deploy/deploy.sh root@<machine>
```

Settings go in `/etc/tcal.env` (same variables as above), then
`systemctl restart tcal`. Data is in `/var/lib/tcal`. The setup code is in
`journalctl -u tcal` or from `tcal setup-code`.
