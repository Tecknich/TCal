// The iPhone app (a Capacitor shell around this same web app).
//
// The calendar always lives on the phone (local/backend.ts), so the app works
// with no server and offline. The user can connect it to a TCal server; then
// the phone keeps its own copy and syncs it with the server both ways
// (local/sync.ts). The bundled page loads from capacitor://localhost, a
// different origin from the server, so the app can't use the browser's sign-in
// cookie: it signs in once with mode "token", keeps that device token in the
// iOS Keychain and sends it as a bearer token. Reminders become local
// notifications on the phone.
import { Capacitor } from "@capacitor/core";
import { type DueReminder, configureApi, get } from "./api";

export const isNative = Capacitor.isNativePlatform();

const SERVER_KEY = "tcal.server";
const TOKEN_KEY = "tcal.token";
const MODE_KEY = "tcal.mode";

/**
 * How the app keeps its calendar: on the phone only, on the phone synced with
 * a server, or not chosen yet (first launch).
 */
export type Mode = "local" | "sync" | null;

let server: string | null = null;
let token: string | null = null;
let mode: Mode = null;

// Capacitor plugins are proxies that answer every property, "then" included,
// so a plugin must never be the value of a promise (awaiting it hangs forever
// on iOS). These return the module, and callers take the plugin from it.
const secureModule = () => import("capacitor-secure-storage-plugin");
const sync = () => import("./local/sync");

/** Whether this page runs the phone app's own calendar (also in the dev server with localStorage tcal.mode set). */
const phoneApp = () => isNative || (import.meta.env.DEV && localStorage.getItem(MODE_KEY) !== null);

/** Reads the saved mode, server address and token. Call before the first API request. */
export async function initNative(): Promise<void> {
  if (!phoneApp()) return;
  server = localStorage.getItem(SERVER_KEY);
  const saved = localStorage.getItem(MODE_KEY);
  // Version 1.0 talked to the server directly ("server"); it now syncs a copy instead.
  mode = saved === "local" ? "local" : saved === "sync" || saved === "server" || server ? "sync" : null;
  if (mode) localStorage.setItem(MODE_KEY, mode);
  try {
    token = isNative ? (await (await secureModule()).SecureStoragePlugin.get({ key: TOKEN_KEY })).value || null : sessionStorage.getItem(TOKEN_KEY);
  } catch {
    token = null; /* nothing saved yet */
  }
  if (isNative) void listenForResume();
  if (mode === null) return;
  configureApi({ local: true, base: "", token: null });
  if (mode === "sync") startSyncing();
}

export const serverUrl = () => server;
export const appMode = (): Mode => mode;
export const hasToken = () => token !== null;

function startSyncing() {
  if (!server) return;
  const s = server;
  void sync().then((m) =>
    m.startSync({
      server: s,
      token,
      onTokenRejected: () => void saveToken(null),
    }),
  );
}

/** Keeps the calendar on this phone, with no server. */
export function useLocal() {
  mode = "local";
  localStorage.setItem(MODE_KEY, "local");
  configureApi({ local: true, base: "", token: null });
}

/** Turns what the user typed into an origin like https://calendar.example.com. */
export function normalizeServer(input: string): string {
  let s = input.trim();
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  const u = new URL(s);
  return u.origin;
}

/** Checks that a TCal server answers at the address, then saves it. */
export async function setServer(input: string): Promise<void> {
  const origin = normalizeServer(input);
  let ok = false;
  try {
    const res = await fetch(`${origin}/api/v1/auth/status`);
    const body = (await res.json()) as { setupRequired?: unknown };
    ok = res.ok && typeof body.setupRequired === "boolean";
  } catch {
    ok = false;
  }
  if (!ok) throw new Error(`No calendar server answered at ${origin}. Check the address and that the phone is online.`);
  if (origin !== server) await saveToken(null);
  server = origin;
  localStorage.setItem(SERVER_KEY, origin);
}

/** Points API requests at the server, to sign in there. The phone's calendar is untouched. */
export function talkToServer() {
  configureApi({ local: false, base: server ?? "", token });
}

/** After signing in to the server: keep the calendar on the phone and sync it with the server. */
export function useSync() {
  mode = "sync";
  localStorage.setItem(MODE_KEY, "sync");
  configureApi({ local: true, base: "", token: null });
  startSyncing();
}

/** Back to the phone's own calendar, e.g. after leaving the connect screens. */
export function useOwnCalendar() {
  configureApi({ local: true, base: "", token: null });
}

/**
 * Disconnects from the server. The phone keeps its calendar (as it was at the
 * last sync, plus any changes made since) and works on its own again.
 */
export async function disconnect(): Promise<void> {
  if (server && token) {
    // Best effort: revoke this phone's sign-in on the server.
    void fetch(`${server}/api/v1/auth/logout`, {
      method: "POST",
      credentials: "omit",
      headers: { authorization: `Bearer ${token}` },
    }).catch(() => {});
  }
  await (await sync()).stopSync();
  await saveToken(null);
  server = null;
  localStorage.removeItem(SERVER_KEY);
  useLocal();
}

/** Syncs now, when connected to a server. */
export function syncNow(): Promise<void> {
  return mode === "sync" ? sync().then((m) => m.syncNow()) : Promise.resolve();
}

// ---------- pairing with a QR code from the web ----------

/** What the pairing QR code holds: tcal://pair?server=…&code=… */
export interface PairingLink {
  server: string;
  code: string;
}

export function parsePairingLink(url: string): PairingLink | null {
  try {
    const u = new URL(url);
    if (u.protocol !== "tcal:" || (u.host || u.pathname.replace(/^\/+/, "")) !== "pair") return null;
    const server = u.searchParams.get("server");
    const code = u.searchParams.get("code");
    return server && code ? { server: normalizeServer(server), code } : null;
  } catch {
    return null;
  }
}

let pendingPairing: PairingLink | null = null;
const pairingHandlers = new Set<() => void>();

/** Called with a link the app was opened with (the Camera scanned the pairing QR code). */
export function openedWith(url: string) {
  const p = parsePairingLink(url);
  if (!p) return;
  pendingPairing = p;
  for (const fn of pairingHandlers) fn();
}

/** The pairing link waiting to be used, if any; it's used up by reading it. */
export function takePairing(): PairingLink | null {
  const p = pendingPairing;
  pendingPairing = null;
  return p;
}

/** Runs fn when a pairing link arrives. Returns an unsubscribe function. */
export function onPairing(fn: () => void): () => void {
  pairingHandlers.add(fn);
  return () => pairingHandlers.delete(fn);
}

export async function saveToken(t: string | null): Promise<void> {
  token = t;
  configureApi({ token: t });
  if (mode === "sync" && t) startSyncing();
  if (!isNative) {
    // Dev server only: keep the token for this tab.
    if (t) sessionStorage.setItem(TOKEN_KEY, t);
    else sessionStorage.removeItem(TOKEN_KEY);
    return;
  }
  const s = (await secureModule()).SecureStoragePlugin;
  try {
    if (t) await s.set({ key: TOKEN_KEY, value: t });
    else await s.remove({ key: TOKEN_KEY });
  } catch {
    /* removing a key that isn't there */
  }
}

export const deviceName = () => "iPhone";

// ---------- reminders as local notifications ----------

/** iOS keeps at most 64 pending notifications per app; leave a little room. */
const MAX_PENDING = 60;

const notificationsModule = () => import("@capacitor/local-notifications");

/** A stable 31-bit number for a reminder id (iOS ids are strings, but the plugin wants numbers). */
export function notificationId(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (Math.imul(h, 31) + id.charCodeAt(i)) | 0;
  return h & 0x7fffffff || 1;
}

let syncing: Promise<void> | null = null;

/**
 * Replaces the phone's scheduled notifications with the calendar's upcoming
 * reminders. Runs on launch, when the app comes back to the foreground, and
 * after any change. Never throws.
 */
export function syncReminders(): Promise<void> {
  if (!isNative) return Promise.resolve();
  syncing ??= (async () => {
    try {
      const LN = (await notificationsModule()).LocalNotifications;
      let perm = await LN.checkPermissions();
      if (perm.display === "prompt" || perm.display === "prompt-with-rationale") perm = await LN.requestPermissions();
      if (perm.display !== "granted") return;
      const { items } = await get<{ items: DueReminder[] }>(`/reminders?limit=${MAX_PENDING}`);
      const now = Date.now();
      const due = items.filter((r) => Date.parse(r.fireAt) > now + 1000).slice(0, MAX_PENDING);
      await LN.cancelAll();
      if (!due.length) return;
      await LN.schedule({
        notifications: due.map((r) => ({
          id: notificationId(r.id),
          title: r.title,
          body: r.body,
          schedule: { at: new Date(r.fireAt) },
          extra: { kind: r.kind, targetId: r.targetId, start: r.start },
        })),
      });
    } catch {
      /* offline or signed out: the next sync catches up */
    } finally {
      syncing = null;
    }
  })();
  return syncing;
}

const resumeHandlers = new Set<() => void>();
/** Runs fn whenever the app returns to the foreground. Returns an unsubscribe function. */
export function onResume(fn: () => void): () => void {
  resumeHandlers.add(fn);
  return () => resumeHandlers.delete(fn);
}

async function listenForResume() {
  const { App } = await import("@capacitor/app");
  await App.addListener("appUrlOpen", ({ url }) => openedWith(url));
  const launch = await App.getLaunchUrl().catch(() => undefined);
  if (launch?.url) openedWith(launch.url);
  await App.addListener("resume", () => {
    for (const fn of resumeHandlers) fn();
  });
}
