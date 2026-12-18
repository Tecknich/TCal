# iPhone app

The iPhone app is the same web app (`web/`) bundled into a thin native shell
made with [Capacitor](https://capacitorjs.com). The Xcode project is in `ios/`.
What the shell adds over the website:

- **Works on its own, no server needed.** On first launch the app asks
  whether to keep the calendar on the iPhone or connect to a server. On the
  iPhone, the server's own calendar code (`server/src/core`) runs inside the
  app against a SQLite database (sql.js, kept in the app's storage), so
  everything works the same, with no account and no network.
- **Or synced with your server, and still offline.** Connected to a server,
  the app keeps its own copy of the calendar and syncs it with the server both
  ways (`POST /api/v1/sync`): on launch, when it comes back to the foreground
  or back online, a moment after every change, and every minute while it's
  open. Edits made offline are sent later. When the same event or birthday
  was changed on the phone and elsewhere, the later change wins; the other
  version stays in History, where it can be restored. Settings > Server shows
  when it last synced. **Disconnect** keeps the calendar on the phone.
- **Bringing a phone calendar to a server.** Connecting a phone that already
  has a calendar lists its calendars: each one can be added to the server as
  a new calendar, merged into a server calendar, or left out. Birthdays the
  server already has (same name and date) aren't added twice.
- **Signing in.** The bundled page runs from `capacitor://localhost`, not
  from the server's address, so it can't use the browser's cookie. The easy
  way is pairing: in a browser, open Settings > iPhone app > **Add an iPhone**
  and point the iPhone's Camera at the QR code (it opens
  `tcal://pair?server=…&code=…` in the app), or type the server address and
  the code in the app. A code works once, for 10 minutes. The app can also
  sign in with the password (and the authenticator or recovery code, if
  two-step sign-in is on). Either way the server gives the phone a device
  token, which the app keeps in the iOS Keychain. The phone then shows up
  under Settings > API tokens, where you can revoke it; the app then keeps
  working offline and offers to sign in again. Passkeys are not available
  inside the app: they belong to the server's web address.
- **Its own iPhone layout.** The tab bar, the + button and the calendar's
  top buttons (Today, view, search, calendars) are native SwiftUI controls
  with iOS 26 Liquid Glass (`ios/App/App/GlassChrome.swift`; a material
  look before iOS 26), floating over the page. The page underneath switches
  to an iPhone layout (`web/src/ios.css`): large titles, iPhone-style month,
  week, day and agenda views, swipe between periods, sheets and inset
  grouped lists. The page and the bars talk through `web/src/chrome.ts`.
- **Reminders as notifications.** On launch, whenever the app comes back to
  the foreground, after every change, and when synced changes arrive, the app
  schedules the next reminders (up to 60; iOS allows 64 per app) as local
  notifications. Reminders far ahead are scheduled as earlier ones pass, so
  open the app now and then.

Everything else (calendar, birthdays, settings) is the web app. Export to
`.ics` is only offered in a browser.

## Building the .ipa (on a Mac)

You need:

- Xcode from the App Store, opened once so it installs its components.
- Node.js 24 or newer (`brew install node`, or from nodejs.org): the
  Capacitor command line tool requires it.

Then, from the repository:

```sh
ios/build-ipa.sh
```

It installs the web app's packages, builds it, copies it into the Xcode
project (`npx cap sync ios`), builds the app without signing, and writes
`ios/build/Calendar.ipa`. No Apple account is needed on the Mac for this.

## Releases and the SideStore source

The **ios** workflow (`.github/workflows/ios.yml`) builds the app on a GitHub
macOS runner, so no Mac is needed for releases. It runs when a `v*` tag is
pushed, or by hand under Actions > ios > Run workflow. It attaches
`Calendar.ipa` to the release for the current version (`v` + the version in
`web/package.json`) and adds that version to `sidestore/source.json`, a
SideStore/AltStore source. This only works while the repository is public,
because SideStore downloads without signing in to GitHub.

The [download page](https://tecknich.github.io/TCal/) (`site/`, published by
the **pages** workflow) has one-tap buttons for this. Or add the source in
SideStore once, under **Sources > +**:

```
https://raw.githubusercontent.com/Tecknich/TCal/main/sidestore/source.json
```

Then install **TCalendar** from it. When a new version is released, SideStore
offers the update. Raise the version in `web/package.json` (and the server's)
for each release: SideStore only sees an update when the version changes.

## Installing an .ipa by hand with SideStore

[SideStore](https://sidestore.io) installs apps on the iPhone signed with
your own free Apple ID, and refreshes them before the 7-day signing expires.

1. Get `ios/build/Calendar.ipa` onto the iPhone: AirDrop it, or save it to
   iCloud Drive and find it in the Files app.
2. In SideStore, go to **My Apps**, tap **+**, and pick `Calendar.ipa`.
3. Open **TCalendar**, choose **Use on this iPhone** or connect to your
   server, and allow notifications when asked.

SideStore refreshes the app in the background (its own setting); if it
lapses, open SideStore and tap **Refresh**. A free Apple ID allows three
sideloaded apps at a time, and SideStore itself counts as one.

## Updating

Pull the latest code, run `ios/build-ipa.sh` again, and install the new
`Calendar.ipa` over the old one in SideStore. The server address and sign-in
are kept.

## Developing

- `cd web && npm run build && npx cap sync ios`, then open
  `ios/App/App.xcodeproj` in Xcode to run it in the Simulator or on a phone
  connected by cable (signing with your Apple ID under Signing & Capabilities).
- `web/capacitor.config.ts` holds the app id (`com.tecknich.tcal`), name and
  plugin settings. The native plugins are `@capacitor/local-notifications`,
  `@capacitor/app` (foreground events) and `capacitor-secure-storage-plugin`
  (Keychain).
- `web/src/native.ts` is the shell's side of the web app: mode (on the phone,
  or synced), server address, token, pairing links and notification
  scheduling. `web/src/local/backend.ts` answers the app's `/api/v1` requests
  on the phone (`server/src/core/dataApi.ts`), and `web/src/local/sync.ts`
  runs the sync (`server/src/core/sync.ts`). Elsewhere `isNative` hides what
  doesn't work in the app (passkeys, the .ics download link).
- To try the phone app in a desktop browser, run the dev server
  (`npm run dev` in `web/`), then in the browser console run
  `localStorage.setItem("tcal.mode", "local")` and reload. Add
  `localStorage.setItem("tcal.chrome", "mock")` for the iPhone layout with
  a stand-in for the native bars (`web/src/ChromeMock.tsx`).
- The server allows `capacitor://localhost` through CORS, returns a device
  token for `POST /api/v1/auth/login` with `"mode": "token"` or for a pairing
  code (`POST /api/v1/auth/pair`), and syncs at `POST /api/v1/sync`.
