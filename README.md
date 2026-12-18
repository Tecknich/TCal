# TCal

A personal calendar you host yourself: month, week, day and agenda views,
repeating events, birthdays, US holidays, `.ics` import and export, history
with undo, and an MCP endpoint so Claude can read and change it. One owner,
one password (plus passkeys or an authenticator app), no third-party
accounts. Data is one SQLite file on your machine.

**iPhone app:** add the SideStore/AltStore source from the [download page](https://tecknich.github.io/TCal/).

## Run it

```sh
git clone https://github.com/Tecknich/TCal.git tcal && cd tcal
cp .env.example .env
docker compose up -d --build
docker compose logs tcal | grep "setup code"
```

Then open <http://localhost:3000>, enter the setup code and choose a
password. For HTTPS, a Cloudflare Tunnel or your own reverse proxy, and
everything else, read **[docs/self-hosting.md](docs/self-hosting.md)**.

## Layout

| | |
| - | - |
| [server/](server/README.md) | Fastify + SQLite: REST API (`/api/v1`), MCP (`/mcp`), serves the web app |
| [web/](web/README.md) | React + Vite + FullCalendar web app (installable on desktop and phone) |
| [ios/](docs/iphone-app.md) | iPhone app: works on its own or synced with your server (offline too), reminder notifications, installed with SideStore |
| `Dockerfile`, `compose.yaml`, `docker/` | The container image and optional Caddy / Cloudflare Tunnel |
| `deploy/` | systemd install for Debian/Ubuntu and Proxmox LXC |
| `docs/` | Self-hosting guide, design spec, example deployment |

## License

GPL-3.0. See [LICENSE](LICENSE).
