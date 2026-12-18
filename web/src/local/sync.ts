// The iPhone app connected to a server: the calendar still lives on the phone
// (so it works offline) and this keeps it in step with the server, in both
// directions. It syncs on launch, when the app returns to the foreground,
// when the phone comes back online, shortly after every change, and every
// minute while the app is open. See server/src/core/sync.ts for the rules.
import { runChange } from "../../../server/src/core/store";
import { type SyncRequest, type SyncResponse, clientSync, resetSyncState } from "../../../server/src/core/sync";
import { flushLocal, localDb } from "./backend";

export type SyncState =
  | { kind: "idle"; lastSynced: string | null }
  | { kind: "syncing"; lastSynced: string | null }
  | { kind: "offline"; lastSynced: string | null }
  | { kind: "signed-out"; lastSynced: string | null }
  | { kind: "error"; lastSynced: string | null; message: string };

const LAST_KEY = "tcal.lastSynced";

export interface SyncTarget {
  server: string;
  token: string | null;
  /** Called when the server no longer accepts the token. */
  onTokenRejected: () => void;
}

let target: SyncTarget | null = null;
let current: SyncState = {
  kind: "idle",
  lastSynced: localStorage.getItem(LAST_KEY),
};
const listeners = new Set<(s: SyncState) => void>();
const changeListeners = new Set<() => void>();
let running: Promise<void> | null = null;
let again = false;
let timer: ReturnType<typeof setInterval> | undefined;

function set(s: SyncState) {
  current = s;
  for (const fn of listeners) fn(s);
}

export const syncState = () => current;

/** Calls fn with every new sync state. Returns an unsubscribe function. */
export function onSyncState(fn: (s: SyncState) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Calls fn after a sync brought in changes from the server. */
export function onSyncedChanges(fn: () => void): () => void {
  changeListeners.add(fn);
  return () => changeListeners.delete(fn);
}

class Rejected extends Error {}

async function send(req: SyncRequest): Promise<SyncResponse> {
  const t = target!;
  const res = await fetch(`${t.server}/api/v1/sync`, {
    method: "POST",
    credentials: "omit",
    headers: {
      "content-type": "application/json",
      ...(t.token ? { authorization: `Bearer ${t.token}` } : {}),
    },
    body: JSON.stringify(req),
  });
  if (res.status === 401) throw new Rejected("signed out");
  const data = (await res.json().catch(() => null)) as (SyncResponse & { error?: { message?: string } }) | null;
  if (!res.ok || !data) throw new Error(data?.error?.message ?? `the server answered ${res.status}`);
  return data;
}

/** Syncs now (or right after the sync that is running). Never throws. */
export function syncNow(): Promise<void> {
  if (!target) return Promise.resolve();
  if (running) {
    again = true;
    return running;
  }
  running = (async () => {
    do {
      again = false;
      await syncOnce();
    } while (again && target);
    running = null;
  })();
  return running;
}

async function syncOnce() {
  if (!target) return;
  const lastSynced = current.lastSynced;
  if (current.kind === "signed-out") return; // waits for a new sign-in
  if (typeof navigator !== "undefined" && navigator.onLine === false) return set({ kind: "offline", lastSynced });
  set({ kind: "syncing", lastSynced });
  try {
    const db = await localDb();
    const r = await clientSync(db, send, (client, action, fn) => runChange(db, client, action, fn));
    await flushLocal();
    const now = new Date().toISOString();
    localStorage.setItem(LAST_KEY, now);
    set({ kind: "idle", lastSynced: now });
    if (r.pulled) for (const fn of changeListeners) fn();
  } catch (e) {
    if (e instanceof Rejected) {
      target?.onTokenRejected();
      set({ kind: "signed-out", lastSynced });
    } else if (e instanceof TypeError) {
      set({ kind: "offline", lastSynced }); // fetch couldn't reach the server
    } else {
      set({
        kind: "error",
        lastSynced,
        message: e instanceof Error ? e.message : String(e),
      });
    }
  }
}

/** Starts syncing with the server. Calling it again replaces the server or token. */
export function startSync(t: SyncTarget) {
  target = t;
  if (current.kind === "signed-out" && t.token) set({ kind: "idle", lastSynced: current.lastSynced });
  if (timer === undefined) {
    timer = setInterval(() => {
      if (!document.hidden) void syncNow();
    }, 60_000);
    window.addEventListener("online", () => void syncNow());
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) void syncNow();
    });
  }
  void syncNow();
}

/** Stops syncing. The phone keeps its calendar; the next connection starts with a full sync. */
export async function stopSync(): Promise<void> {
  target = null;
  clearInterval(timer);
  timer = undefined;
  await running;
  resetSyncState(await localDb());
  await flushLocal();
  localStorage.removeItem(LAST_KEY);
  set({ kind: "idle", lastSynced: null });
}
