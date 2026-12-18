# TCal web app

React + Vite + FullCalendar. The server serves the built app at `/`; the
same build is used on desktop (install from the browser) and, later, inside
the iPhone shell.

```sh
npm ci
npm run dev        # http://localhost:5173, API proxied to the server on :3000 (npm run dev in ../server)
npm test           # unit tests (repeat rules, times)
npm run build      # dist/, picked up by the server (TCAL_WEB_DIR, ../web/dist or ../web)
npx playwright test  # end-to-end, desktop and phone sizes; needs both builds
```

- **Calendar**: month, week, day and agenda views; drag to move or resize;
  repeating events with "this / this and following / all" changes; search;
  show or hide calendars. Changes made elsewhere (another device, Claude)
  appear within 30 seconds.
- **Birthdays**: every birthday, soonest first, with age and days away; they
  also show on the calendar in the Birthdays calendar.
- **US Holidays**: a built-in calendar of US federal holidays and common
  observances, every year; hide it from the calendar list like any other.
- **Settings**: calendars, time zone, password, passkeys, authenticator app,
  recovery codes, API tokens, .ics import/export, history with revert.
- **First run**: the setup screen asks for the one-time code from
  `tcal setup-code` on the server (or the server log), then the password.
