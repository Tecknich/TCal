// The iPhone app (a Capacitor shell around this same web app).
//
// The bundled page loads from capacitor://localhost, a different origin from
// the calendar server, so the app can't use the browser's sign-in cookie.
// Instead it signs in once with mode "token", keeps that device token in the
// iOS Keychain and sends it as a bearer token. The server address is entered
// on first launch. Reminders become local notifications on the phone.
import { Capacitor } from "@capacitor/core";
import { type DueReminder, configureApi, get } from "./api";

export const isNative = Capacitor.isNativePlatform();

const SERVER_KEY = "tcal.server";
const TOKEN_KEY = "tcal.token";

let server: string | null = null;

const secure = () => import("capacitor-secure-storage-plugin").then((m) => m.SecureStoragePlugin);

/** Reads the saved server address and token. Call before the first API request. */
export async function initNative(): Promise<void> {
  if (!isNative) return;
  server = localStorage.getItem(SERVER_KEY);
  let token: string | null = null;
  try {
    token = (await (await secure()).get({ key: TOKEN_KEY })).value || null;
  } catch {
    /* nothing saved yet */
  }
  configureApi({ base: server ?? "", token, onTokenRejected: () => void saveToken(null) });
  void listenForResume();
}

export const serverUrl = () => server;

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
  await saveToken(null);
  server = origin;
  localStorage.setItem(SERVER_KEY, origin);
  configureApi({ base: origin, token: null });
}

/** Forgets the server (and the sign-in that goes with it). */
export async function forgetServer(): Promise<void> {
  await saveToken(null);
  await clearReminders();
  server = null;
  localStorage.removeItem(SERVER_KEY);
  configureApi({ base: "", token: null });
}

export async function saveToken(token: string | null): Promise<void> {
  configureApi({ token });
  if (!isNative) return;
  const s = await secure();
  try {
    if (token) await s.set({ key: TOKEN_KEY, value: token });
    else await s.remove({ key: TOKEN_KEY });
  } catch {
    /* removing a key that isn't there */
  }
  if (!token) await clearReminders();
}

export const deviceName = () => "iPhone";

// ---------- reminders as local notifications ----------

/** iOS keeps at most 64 pending notifications per app; leave a little room. */
const MAX_PENDING = 60;

const notifications = () => import("@capacitor/local-notifications").then((m) => m.LocalNotifications);

/** A stable 31-bit number for a reminder id (iOS ids are strings, but the plugin wants numbers). */
export function notificationId(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (Math.imul(h, 31) + id.charCodeAt(i)) | 0;
  return (h & 0x7fffffff) || 1;
}

let syncing: Promise<void> | null = null;

/**
 * Replaces the phone's scheduled notifications with the server's upcoming
 * reminders. Runs on launch, when the app comes back to the foreground, and
 * after any change. Never throws.
 */
export function syncReminders(): Promise<void> {
  if (!isNative) return Promise.resolve();
  syncing ??= (async () => {
    try {
      const LN = await notifications();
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

async function clearReminders() {
  if (!isNative) return;
  try {
    await (await notifications()).cancelAll();
  } catch {
    /* ignore */
  }
}

const resumeHandlers = new Set<() => void>();
/** Runs fn whenever the app returns to the foreground. Returns an unsubscribe function. */
export function onResume(fn: () => void): () => void {
  resumeHandlers.add(fn);
  return () => resumeHandlers.delete(fn);
}

async function listenForResume() {
  const { App } = await import("@capacitor/app");
  await App.addListener("resume", () => {
    for (const fn of resumeHandlers) fn();
  });
}
