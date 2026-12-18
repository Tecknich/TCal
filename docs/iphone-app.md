# iPhone app

The iPhone app is the same web app (`web/`) bundled into a thin native shell
made with [Capacitor](https://capacitorjs.com). The Xcode project is in `ios/`.
What the shell adds over the website:

- **Its own sign-in.** The bundled page runs from `capacitor://localhost`, not
  from the server's address, so it can't use the browser's cookie. On first
  launch it asks for the server address (for example
  `https://calendar.example.com`), then signs in with the password (and the
  authenticator or recovery code, if two-step sign-in is on). The server gives
  it a device token, which the app keeps in the iOS Keychain. The phone then
  shows up under Settings > API tokens, where you can revoke it. Signing out in
  the app revokes it too. Passkeys are not available inside the app: they
  belong to the server's web address. Add them from a browser.
- **Reminders as notifications.** On launch, whenever the app comes back to
  the foreground, after every change, and when changes from elsewhere (another
  device, Claude) arrive, the app fetches the next reminders from the server
  and schedules up to 60 of them as local notifications (iOS allows 64 per
  app). Reminders added elsewhere while the app hasn't been opened for a long
  time can be missed; open the app now and then.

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

Then install **Calendar** from it. When a new version is released, SideStore
offers the update. Raise the version in `web/package.json` (and the server's)
for each release: SideStore only sees an update when the version changes.

## Installing an .ipa by hand with SideStore

[SideStore](https://sidestore.io) installs apps on the iPhone signed with
your own free Apple ID, and refreshes them before the 7-day signing expires.

1. Get `ios/build/Calendar.ipa` onto the iPhone: AirDrop it, or save it to
   iCloud Drive and find it in the Files app.
2. In SideStore, go to **My Apps**, tap **+**, and pick `Calendar.ipa`.
3. Open **Calendar**, enter the server address, sign in, and allow
   notifications when asked.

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
- `web/src/native.ts` is the shell's side of the web app: server address,
  token, and notification scheduling. Elsewhere `isNative` hides what doesn't
  work in the app (passkeys, the .ics download link).
- The server already allows `capacitor://localhost` through CORS and returns a
  device token for `POST /api/v1/auth/login` with `"mode": "token"`.
