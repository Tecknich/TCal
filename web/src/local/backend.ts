// Standalone mode: the calendar runs entirely on the phone. The server's own
// calendar code (server/src/core) runs here against a SQLite database kept in
// IndexedDB, behind the same /api/v1 routes the web app already calls.
import initSqlJs from "sql.js";
import wasmUrl from "sql.js/dist/sql-wasm.wasm?url";
import { ensureDefaultCalendar } from "../../../server/src/core/calendars";
import { handleDataRequest } from "../../../server/src/core/dataApi";
import { AppError } from "../../../server/src/core/errors";
import { migrate } from "../../../server/src/core/schema";
import { setDefaultZone } from "../../../server/src/core/settings";
import type { DB } from "../../../server/src/core/sql";
import { wrap } from "./sqlite";

const IDB_NAME = "tcal-local";
const STORE = "files";
const KEY = "tcal.db";

function idb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(IDB_NAME, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function load(): Promise<Uint8Array | null> {
  const d = await idb();
  return new Promise((resolve, reject) => {
    const r = d.transaction(STORE).objectStore(STORE).get(KEY);
    r.onsuccess = () => resolve((r.result as Uint8Array | undefined) ?? null);
    r.onerror = () => reject(r.error);
  });
}
async function save(bytes: Uint8Array | null): Promise<void> {
  const d = await idb();
  return new Promise((resolve, reject) => {
    const t = d.transaction(STORE, "readwrite");
    if (bytes) t.objectStore(STORE).put(bytes, KEY);
    else t.objectStore(STORE).delete(KEY);
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
  });
}

let opening: Promise<DB> | null = null;
let flush: () => Promise<void> = async () => {};

/** Opens (or creates) the phone's calendar database. */
export function localDb(): Promise<DB> {
  opening ??= (async () => {
    const SQL = await initSqlJs({ locateFile: () => wasmUrl });
    const raw = new SQL.Database((await load()) ?? undefined);
    raw.exec("PRAGMA foreign_keys = ON");
    let timer: ReturnType<typeof setTimeout> | undefined;
    let dirty = false;
    flush = async () => {
      clearTimeout(timer);
      if (!dirty) return;
      dirty = false;
      await save(raw.export());
      raw.exec("PRAGMA foreign_keys = ON"); // export() resets pragmas
    };
    const db = wrap(raw, () => {
      dirty = true;
      clearTimeout(timer);
      timer = setTimeout(() => void flush(), 300);
    });
    migrate(db);
    // A phone synced with a server gets its calendars from the server.
    if (localStorage.getItem("tcal.mode") !== "sync") ensureDefaultCalendar(db);
    // A new phone calendar starts in the phone's own time zone.
    if (!db.prepare("SELECT 1 FROM settings WHERE key = 'timezone'").get()) setDefaultZone(db, Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
    window.addEventListener("pagehide", () => void flush());
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) void flush();
    });
    return db;
  })();
  return opening;
}

/** Writes any pending changes to storage now. */
export const flushLocal = () => flush();

/** Deletes the phone's calendar (after it has been moved to a server, or on request). */
export async function eraseLocal(): Promise<void> {
  opening = null;
  flush = async () => {};
  await save(null);
}

/** Runs one /api/v1 request on the phone. Errors come back shaped like the server's. */
export async function localRequest(method: string, url: string, body: unknown): Promise<{ status: number; data: unknown }> {
  const db = await localDb();
  const u = new URL(url, "http://local");
  const path = u.pathname.replace(/^\/api\/v1/, "");
  if (path === "/auth/status") return { status: 200, data: { setupRequired: false, authenticated: true } };
  if (path === "/auth/logout") return { status: 200, data: { ok: true } };
  try {
    const data = handleDataRequest(db, {
      method,
      path,
      query: Object.fromEntries(u.searchParams),
      body,
      client: "device:iPhone",
    });
    return { status: 200, data };
  } catch (e) {
    if (e instanceof AppError)
      return {
        status: e.status,
        data: { error: { code: e.code, message: e.message } },
      };
    return {
      status: 500,
      data: {
        error: {
          code: "error",
          message: e instanceof Error ? e.message : String(e),
        },
      },
    };
  }
}
