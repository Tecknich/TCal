# Personal calendar — design

Date: 2026-12-17. Revised 2026-12-17 with the owner's answers (Cloudflare
domain, container provisioning, Birthdays). Status: awaiting approval.

## Intent

A personal, single-user calendar in the style of Google Calendar, hosted at
home on a Proxmox server, used from a web browser, an iPhone, and the desktop. Claude
agents must be able to read and change the calendar as a first-class feature,
not an afterthought.

Decided by the owner:

- Personal use, one person.
- Hosted on the owner's Proxmox server, reached by key-based SSH from the
  owner's dev machine.
- Claude integration through an API and/or an MCP connector.
- Phone approach: web app plus a thin native iPhone shell, installed and
  refreshed through SideStore with a free Apple ID. A MacBook is available for
  builds.
- A native Swift app is likely later, so the server must not assume the web
  front end is its only client.
- The owner has a domain on Cloudflare (written below as `<domain>`), used
  for real HTTPS certificates and to reach the MCP server from Claude's cloud.
- The builder may create the calendar container on the Proxmox host itself.
- Birthdays: a separate Birthdays tab listing every birthday, and each
  birthday shown on the calendar.
- The app works away from home, behind its own login: a single hashed
  password and a login cookie. No Cloudflare Access, no Google or Apple
  sign-in, no other accounts.

Everything below that is not in this list is the designer's call and can be
overridden.

## Goals

1. Month, week, day and agenda views; create, edit, delete; drag to move and
   resize; all-day and multi-day events.
2. Several colored calendars (e.g. Personal, Work) that can be shown or hidden.
3. Recurring events (daily/weekly/monthly/yearly, intervals, end date or
   count, weekday selection), with "this event / this and following / all"
   edits and deletes.
4. Reminders per event (e.g. 10 minutes before), delivered as local
   notifications on the iPhone.
5. Text search across title, location and notes.
6. Import and export of `.ics` files, so existing events can be brought in.
7. Birthdays: add, edit and delete birthdays; a Birthdays tab listing them
   all; each one shown on the calendar every year, with an optional reminder.
8. A documented HTTP API that every client uses, and an MCP server over the
   same logic so a Claude agent can list, search, create, update and delete
   events, manage birthdays and find free time, from every Claude app
   (claude.ai, phone, Desktop, Code).
9. Installable: iPhone app via SideStore, desktop app via browser install.

## Non-goals (v1)

- Multiple users, sharing, invitations, attendee RSVPs.
- Live two-way sync with Google, iCloud or CalDAV.
- Editing while offline. (Viewing already-loaded data offline is fine.)
- Sign-in with Google, Apple or other providers; sign-up for other people.
- Home-screen widgets, Apple Watch, Siri.
- Remote push notifications (unavailable with free signing).

## Anti-goals

- A Claude agent silently destroying data. Deletes are soft (recoverable for
  30 days) and every change records which client made it.
- An unauthenticated service on the LAN. Every route except login and health
  requires a session or a token.
- Two diverging front ends. Web, desktop and the iPhone shell run the same
  built web app.

## Constraints

- The host runs Proxmox VE 9 with one LXC container per service. No Docker
  on the host.
- Free Apple signing: 7-day expiry (handled by SideStore), no remote push,
  limited app IDs — so one app ID, no extensions.
- iOS allows at most 64 pending local notifications per app.
- Browsers only allow app install and service workers on HTTPS.
- The dev machine is Arch Linux; iOS builds happen on the MacBook.

## Approaches considered

1. **Web app only (installable PWA).** One codebase, no build pipeline.
   Rejected as the end state because reminders on iPhone would depend on web
   push, which needs extra infrastructure and is less reliable.
2. **Web app plus thin native iPhone shell — chosen by the owner.** The same
   web app wrapped with Capacitor; the shell adds local notifications. One
   codebase, real reminders, MacBook needed only to build.
3. **Web app plus separate SwiftUI app.** Best phone feel and widgets, but
   every feature built twice. Deferred; the API is designed so this can
   replace the shell later without server changes.

## Architecture

One service, one container.

```
 LAN:      iPhone shell, browsers, Claude Code
             │ https://calendar.<domain>  (Pi-hole answers with the LAN IP)
             ▼
           Caddy ──────────────┐
                               ▼
 Internet: Claude cloud ─ Cloudflare ─ cloudflared ─ Node service ─ SQLite
           (claude.ai,  https://calendar.<domain>/mcp   ├ /api/v1 (REST)
            phone,      only /mcp is let through        ├ /mcp    (MCP)
            Desktop)                                    └ /       (web app)
```

- **Container:** new unprivileged LXC `calendar`, Debian 13, 1 core,
  1 GB RAM, 8 GB disk, static LAN IP or DHCP reservation. Node
  runs directly under systemd; Caddy in the same container terminates TLS
  for LAN clients; `cloudflared` in the same container carries the public
  MCP traffic (see "Network and HTTPS").
- **Server:** TypeScript on Node 22, Fastify, SQLite through `better-sqlite3`.
  A core module holds all calendar logic (validation, recurrence expansion,
  free-time search). REST routes and MCP tools are thin layers over it, so
  they cannot drift apart.
- **Web app:** React + Vite + TypeScript. FullCalendar (MIT packages:
  daygrid, timegrid, list, interaction) for the grid and drag behavior;
  custom UI for everything around it. Responsive: sidebar layout on desktop,
  single-column with bottom controls on phone.
- **iPhone shell:** Capacitor project in the same repo. Web assets are bundled
  in the app; it talks to the server URL entered on first launch. Uses the
  Local Notifications plugin. Because bundled assets load from
  `capacitor://localhost` (a different origin from the server), the shell
  does not use cookies: it logs in with the password once, receives a bearer
  token, and keeps it in the iOS Keychain. The server allows that origin via
  CORS. (Designer's call; the future Swift app will log in the same way.)
- **Repo layout:** `server/`, `web/`, `ios/`, `deploy/`, `docs/`. One git
  repository.

## Data model

- `calendars`: id, name, color, visible, sort order, deleted_at.
- `events`: id (UUID), ical_uid, calendar_id, title, location, notes, start, end,
  all_day, timezone (IANA name), rrule (RFC 5545 string or null),
  reminders (list of minutes-before), created/updated timestamps,
  deleted_at, last_changed_by.
- `event_overrides`: for a recurring series, a changed or cancelled single
  occurrence, keyed by series id + original start.
- `birthdays`: id (UUID), name, month, day, year (optional, used to show the
  age), notes, reminder (none, or days before plus time of day; default on
  the day at 09:00), created/updated timestamps, deleted_at, last_changed_by.
- `api_tokens`: name, hash, scope (`read` or `read-write`), last used.
- `audit_log`: time, client (web / token name), action, event or birthday
  id, before/after.

Timed events are stored as UTC instants plus the timezone they were created
in, so recurrences follow local wall-clock time across daylight-saving
changes. All-day events are stored as dates with no timezone.

Recurrence is expanded on the server (with the `rrule` library) for a
requested date range; clients never expand rules themselves.

## API

REST under `/api/v1`, JSON, described by an OpenAPI document served at
`/api/v1/openapi.json` (this is the contract for the future Swift app).

- `GET /events?from&to&calendar&q` — expanded occurrences in a range, or
  search. Includes birthday occurrences (marked `kind: "birthday"`) unless
  the Birthdays calendar is excluded.
- `POST /events`, `GET/PATCH/DELETE /events/{id}` — with a `scope` parameter
  (`this`, `following`, `all`) for recurring series.
- `POST /events/{id}/restore`.
- `GET/POST/PATCH/DELETE /calendars`.
- `GET /freebusy?from&to&duration` — free slots.
- `POST /import` (`.ics` upload into a chosen calendar), `GET /export.ics`.
- `GET /history`, `POST /history/{id}/revert` — see "Undo" below.
- `GET/POST /birthdays`, `GET/PATCH/DELETE /birthdays/{id}`,
  `POST /birthdays/{id}/restore`.
- `GET /changes?since=` — changed event and birthday ids since a cursor, for
  client refresh.
- `POST /auth/login`, `POST /auth/logout`, token management routes.

## Claude integration

An MCP server at `/mcp` (streamable HTTP, official TypeScript SDK), in the same
process. Tools:

`list_calendars`, `list_events` (date range), `search_events`, `get_event`,
`create_event`, `update_event`, `delete_event`, `find_free_time`,
`list_birthdays`, `add_birthday`, `update_birthday`, `delete_birthday`.

- Authenticated with a bearer token created in the app's Settings page; a
  token can be read-only.
- **Reaching it from every Claude app (owner has a Cloudflare domain).**
  Claude's custom connectors connect from Anthropic's cloud, so the MCP
  endpoint is published at `https://calendar.<domain>/mcp` through a
  Cloudflare Tunnel: `cloudflared` in the container makes an outbound
  connection to Cloudflare, so no port is opened on the home router. The
  same tunnel serves the web app and API (see "Network and HTTPS").
- **No OAuth in v1.** Claude custom connectors accept a fixed credential
  sent as a request header. The owner creates a token in Settings, then adds
  a custom connector in claude.ai with the URL above and the token as an
  `Authorization: Bearer` header, once. The connector then works in
  claude.ai, the Claude phone app, Claude Desktop and Claude Code. OAuth
  (dynamic client registration) can be added later without changing tools.
- **Hardening of the public path:** tokens are long random values stored
  hashed; failed auth on `/mcp` is rate limited; the token can be revoked
  from Settings at any time; a Cloudflare WAF rule can additionally limit
  `/mcp` to Anthropic's published outbound IP ranges.
- Tool results state times with explicit timezone and weekday so an agent
  does not miscount dates.
- Deletes through MCP are soft, like everywhere else.
- Claude Code can also connect to `/mcp` directly on the LAN with the same
  URL and token. No stdio bridge or private CA is needed anywhere.

## Birthdays

Requested by the owner; details are the designer's calls.

- **Birthdays tab:** a top-level tab next to the calendar views listing every
  birthday, sorted by next occurrence, each row showing name, date, the age
  they turn (when the year is known) and how many days away it is. A search
  box filters the list. Add, edit and delete happen from this tab.
- **On the calendar:** birthdays appear as all-day entries, e.g. "Anna's
  birthday (34)", in a built-in "Birthdays" calendar with its own color that
  can be shown or hidden like any other. They are generated from the
  `birthdays` table for the requested range, not stored as events, so
  editing a birthday updates every year at once. Clicking one opens the
  birthday's edit form. They cannot be dragged.
- **29 February:** shown on 28 February in non-leap years.
- **Reminders:** each birthday can carry one reminder (default: on the day at
  09:00 local time), delivered like event reminders.
- **Free time:** birthdays never block free time.
- **Export:** `GET /export.ics` includes birthdays as yearly all-day events.
  Importing birthdays from contacts (vCard) is not in v1.
- **Undo:** creates, edits and deletes of birthdays are soft and appear in
  History like events.

## Import (designer's calls)

Meant for bringing events over from Google or iCloud, occasionally rather
than continuously. The user picks the target calendar. Each event keeps its
iCalendar UID, so importing the same file again updates events instead of
duplicating them. Supported: title, times, all-day, location, notes, RRULE,
EXDATE, changed single occurrences, alarms (as reminders). Not supported and
dropped: attendees, attachments, RDATE. The import ends with a summary of how
many events were added, updated, and what was dropped — never silently.

## Undo (designer's calls)

"Recoverable" covers every change, not just event deletes:

- Deleting an event or a calendar is soft; both can be restored for 30 days.
- Every create, update, series split and delete writes a before/after record.
  `POST /history/{id}/revert` puts the affected events back to the "before"
  state.
- Settings has a History page listing recent changes with the client that
  made them and a Revert button. No richer trash UI in v1.

## Free time (designer's calls)

`find_free_time` and `/freebusy` treat timed events on all non-deleted
calendars as busy, including hidden ones. All-day events do not block. Slots
are searched inside a daily window, default 08:00–20:00 local time, which the
caller can override.

## Login and security

- Single account. Password set on first run, stored as an argon2 hash.
  Browser and shell sessions use an HTTP-only cookie.
- Bearer tokens for API and MCP clients, shown once, stored hashed.
- Login is rate limited.
- HTTPS: see "Network and HTTPS".

## Network and HTTPS

Update 2026-12-17 (owner's choice): HTTPS and the tunnel run on the Pi the
owner already uses for this (Caddy and cloudflared), instead of in the
calendar container. The Pi's Caddy proxies `calendar.<domain>` to the
container's port 3000; the app trusts forwarded
headers only from the Pi and refuses every other client except localhost.
Pi-hole points the name at the Pi. The rest of this section describes the
original single-container plan.

The owner's Cloudflare domain replaces the private certificate authority.

- **One name everywhere:** `calendar.<domain>`. Public DNS points it at the
  Cloudflare Tunnel; Pi-hole overrides it to the container's LAN IP, so on
  the home network traffic stays local.
- **LAN certificate:** Caddy gets a real Let's Encrypt certificate for
  `calendar.<domain>` with the DNS challenge, using a Cloudflare API token
  limited to editing DNS on that one zone. Nothing has to be trusted on any
  device.
- **Tunnel:** created in the Cloudflare dashboard by the owner (it needs
  their Cloudflare login); its token is placed on the container by the owner
  from the runbook, never pasted into chat. Ingress: `calendar.<domain>` →
  `http://localhost:<port>`, so the web app, the iPhone app and Claude all
  work away from home, each behind the app's own authentication.

## Internet-facing login

Because the whole app is reachable from the internet:

- Every route requires a session or token unless it is explicitly marked
  public (health, login, first-run setup, login status, OpenAPI). The check
  uses the matched route, never the raw URL.
- Password: at least 10 characters, argon2 hash. First-run setup only works
  while no password exists and needs a one-time setup code printed in the
  server log (`tcal setup-code` on the container), so nobody else can claim
  the account first.
- Two-step sign-in (owner's request), optional and set up in Settings:
  - **Authenticator app (TOTP):** 6-digit codes, 30-second steps, one step of
    clock drift allowed, a code can't be reused.
  - **Passkeys (WebAuthn):** several can be registered (laptop, phone,
    security key). A passkey works as the second step after the password, or
    on its own ("Sign in with a passkey"), since it already combines the
    device and its unlock. They are bound to `calendar.<domain>`, so they
    need that hostname over HTTPS (`TCAL_ORIGIN` on the container), not the
    bare IP address.
  - **Recovery codes:** ten one-time codes, created with the first second
    factor and shown once; they can be regenerated with the password.
  - Once any second factor exists, every password sign-in needs one,
    including the iPhone app's (which uses a code or recovery code; passkeys
    inside the wrapped app are not in v1). Adding or removing a factor needs
    the password, and an existing authenticator must be turned off before
    it can be replaced. A sign-in step expires after 5 minutes or 5 wrong tries.
  - Lockout recovery on the container: `tcal reset-mfa` and
    `tcal reset-password` (which offers to remove passkeys and the
    authenticator too).
  - API tokens (Claude) are unaffected, and cannot change sign-in settings.
- Login and setup are rate limited per client IP (taken from the trusted
  local proxy: Caddy or cloudflared).
- Session cookie: HTTP-only, SameSite=Lax, Secure over HTTPS, 30 days.
  Cookie-authenticated writes from another site's Origin are refused.
- Security headers: nosniff, no framing, same-origin referrer.
- Changing the password signs out every session and device.

## Reminders on iPhone

On launch, on return to foreground, and after any edit, the shell asks the
server for upcoming event and birthday reminders and reschedules local notifications for the
nearest ones (up to 60, inside the iOS limit). Reminders created by Claude or
on the web while the phone app has not been opened for a long time may be
missed; this is the accepted cost of free signing.

## Desktop

The web app installed from Chrome or Edge on Linux, or Safari "Add to Dock" on
the MacBook. No Electron wrapper.

## Backups

Nightly SQLite snapshot (events, birthdays, settings) kept for 14 days inside the container. The container
itself should be added to the existing Proxmox backup job.

## Testing

- Server: unit tests for recurrence, timezone/DST, series edits and birthday
  expansion (including 29 February and ages); API tests
  against a temporary database; MCP tool tests through the SDK client.
- Web: Playwright tests for create, drag, recurring edit, search and the
  Birthdays tab, at desktop and phone sizes.
- iPhone shell: manual check on the device.

## Delivery order

1. Server, API and data model (events and birthdays), with tests.
2. Web app with the Birthdays tab, deployed to the calendar container — usable
   calendar on web and desktop.
3. MCP server, tokens and the Cloudflare Tunnel — usable from every Claude
   app.
4. iPhone shell, built on the MacBook, installed through SideStore.

Each step leaves something working.

## Owner's tasks (runbook)

The builder creates the container and deploys by script. These steps need
the owner's own accounts and are written up in `deploy/RUNBOOK.md`:

1. In Cloudflare: create the tunnel and a DNS-edit API token for the zone,
   and place both on the container as the runbook shows.
2. In Pi-hole: add the local record `calendar.<domain>` → container IP.
3. In Proxmox: add the calendar container to the backup job.
4. In claude.ai: add the custom connector (URL and token header).

## Open questions for the owner

None. HTTPS (question 1) is settled by the Cloudflare domain, and
provisioning (question 2) by the owner's go-ahead to create the container.

## Left to the builder

Library versions, exact table definitions and indexes, UI styling, component
structure, test file layout, systemd and Caddy config details.
