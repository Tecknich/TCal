# TCal server

One Node process: REST API at `/api/v1` (OpenAPI at `/api/v1/openapi.json`),
the built web app at `/` (see ../web), and the MCP endpoint for Claude at `/mcp`. Data is one
SQLite file.

```sh
npm ci
npm test            # unit + API tests
npm run dev         # http://127.0.0.1:3000, data in ./data/tcal.db
npm run build && npm start
```

## Configuration (environment)

| Variable | Default | |
| - | - | - |
| `TCAL_DB` | `./data/tcal.db` | SQLite file |
| `TCAL_BACKUP_DIR` | `<db dir>/backups` | Nightly snapshots, 14 kept |
| `TCAL_PORT` / `TCAL_HOST` | `3000` / `127.0.0.1` | Where to listen |
| `TCAL_ORIGIN` | from the request | Public address(es), comma separated; needed for passkeys and OAuth |
| `TCAL_TZ` | system zone | Initial calendar timezone (changeable in Settings) |
| `TCAL_TRUSTED_PROXIES` | | IPs/CIDRs whose `X-Forwarded-*` headers are trusted (plus localhost) |
| `TCAL_ALLOW_ONLY` | | Refuse every client except these IPs/CIDRs (plus localhost) |
| `TCAL_CORS_ORIGINS` | | Extra origins besides the iPhone app |
| `TCAL_WEB_DIR` | `../web/dist` or `../web` | Built web app to serve at `/` |

Running it for real (Docker, HTTPS, Cloudflare Tunnel, systemd):
[../docs/self-hosting.md](../docs/self-hosting.md).

## First run

`POST /api/v1/auth/setup {"password": "..."}` sets the single password (the
web app shows this as a first-run screen). After that, sign in with
`/auth/login` (cookie, or `mode: "token"` for the iPhone app), and create API
tokens for Claude under `/tokens`.

## MCP (Claude)

`POST /mcp` is a stateless streamable-HTTP MCP server (official SDK) over the
same core functions as the REST API. It accepts only `Authorization: Bearer
<token>` (no cookies). A read-only token sees only the read tools. Tools:
`list_calendars`, `list_events`, `search_events`, `get_event`,
`find_free_time`, `list_birthdays`, and with read-write `create_event`,
`update_event`, `delete_event`, `restore_event`, `add_birthday`,
`update_birthday`, `delete_birthday`, `restore_birthday`. Results describe
times with weekday and timezone (`Fri 2026-12-18 09:30–10:15 (Europe/London)`).
Changes are recorded as `token:<name>` in History. Twenty bad tokens from one
address in 15 minutes get 429s.

Claude's hosted apps connect with OAuth (authorization code + PKCE, dynamic
client registration), found from the `WWW-Authenticate` header on the 401:
`/.well-known/oauth-protected-resource/mcp`,
`/.well-known/oauth-authorization-server`, `/oauth/register`,
`/oauth/authorize` (needs the owner's normal sign-in, then Allow) and
`/oauth/token`. Only Claude's callback and loopback redirect URIs can be
registered. The access token is an ordinary API token, listed and revocable
in Settings. Codes last 5 minutes and work once; there are no refresh tokens
(the token lasts until revoked).

## Conventions

- Timed values are UTC instants; input without an offset is read in the
  event's timezone. All-day values are `YYYY-MM-DD` with an exclusive end.
- Repeating events are expanded by the server. An occurrence id is
  `eventId::originalStart`; edit one with `PATCH /events/{id}?scope=this`
  (`following` splits the series, `all` edits every occurrence).
- Every change is recorded with the client that made it and can be reverted
  from `/history`. Deletes are soft for 30 days.
- Birthdays live under `/birthdays` and show up in `/events` in the built-in
  `birthdays` calendar.
- US holidays show up in `/events` in the built-in, read-only `holidays`
  calendar ("US Holidays"): the federal holidays, with the weekday they are
  observed on when they fall on a weekend, plus common observances (Valentine's
  Day, Easter, Mother's and Father's Day, Halloween, Christmas Eve, daylight
  saving changes and so on). They are computed for any year, not stored.
  It can be renamed, recoloured or hidden like the Birthdays calendar.
