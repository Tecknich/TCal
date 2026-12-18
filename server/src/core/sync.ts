// Two-way sync between the iPhone app's own database and the server.
//
// Both sides run the same calendar code, and every change to a calendar,
// event, override or birthday goes through the audit log (store.ts). The phone
// sends the rows it changed since its last sync, the server applies them and
// answers with every row changed since the phone's cursor. When both sides
// changed the same row, the newer change wins (by audit-log time); the other
// side's version stays in History, where it can be restored.
import { badRequest } from "./errors.js";
import { setDefaultZone, setSetting } from "./settings.js";
import type { DB } from "./sql.js";
import { type Change, type Entity, type Row, TRACKED, getRow, nowIso } from "./store.js";

/** Rows must be written parents first: calendars, events, then overrides. */
export const ENTITY_ORDER: Entity[] = ["calendar", "event", "override", "birthday"];

export interface SyncRow {
  entity: Entity;
  id: string;
  /** The whole row, or null when it was removed. */
  row: Row | null;
  /** When it was last changed (ISO time of the audit entry). */
  changedAt: string;
}

export interface SyncRequest {
  /** The server cursor from the last sync; 0 for a full copy. */
  since: number;
  changes?: SyncRow[];
  /** The phone's settings, sent when they changed there since the last sync. */
  settings?: Record<string, string>;
}

export interface SyncResponse {
  cursor: number;
  rows: SyncRow[];
  settings: Record<string, string>;
  applied: number;
  /** Changes not applied because the server had a newer one; that one is in rows. */
  skipped: number;
}

/** Settings a phone may change through sync. */
const SYNCED_SETTINGS = ["timezone", "birthdays_color", "birthdays_visible", "birthdays_name", "holidays_color", "holidays_visible", "holidays_name"];

const columnCache = new WeakMap<DB, Map<string, Set<string>>>();
function columns(db: DB, table: string): Set<string> {
  let m = columnCache.get(db);
  if (!m) columnCache.set(db, (m = new Map()));
  let cols = m.get(table);
  if (!cols) {
    cols = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
    m.set(table, cols);
  }
  return cols;
}

const order = (a: SyncRow, b: SyncRow) => ENTITY_ORDER.indexOf(a.entity) - ENTITY_ORDER.indexOf(b.entity);

export function cursorOf(db: DB): number {
  return (db.prepare("SELECT COALESCE(MAX(seq), 0) s FROM audit_log").get() as { s: number }).s;
}

/** When a row was last changed, by the audit log (or null if it never was). */
function lastChanged(db: DB, entity: Entity, id: string): { time: string; client: string } | undefined {
  return db.prepare("SELECT time, client FROM audit_log WHERE entity = ? AND entity_id = ? ORDER BY seq DESC LIMIT 1").get(entity, id) as
    | { time: string; client: string }
    | undefined;
}

/** Every row, for a first sync. */
export function allRows(db: DB): SyncRow[] {
  const all: SyncRow[] = [];
  for (const entity of ENTITY_ORDER) {
    for (const row of db.prepare(`SELECT * FROM ${TRACKED[entity].table}`).all() as Row[]) {
      const id = String(row.id);
      all.push({ entity, id, row, changedAt: lastChanged(db, entity, id)?.time ?? String(row.updated_at ?? row.created_at ?? nowIso()) });
    }
  }
  return all;
}

/**
 * Rows the audit log shows as changed after sequence `since`, each with its
 * current value. excludeClient leaves out changes that client made (on the
 * phone: rows that came from the server).
 */
export function changedRows(db: DB, since: number, excludeClient?: string): SyncRow[] {
  const entries = db
    .prepare("SELECT entity, entity_id, time, client FROM audit_log WHERE seq > ? ORDER BY seq")
    .all(since) as { entity: Entity; entity_id: string; time: string; client: string }[];
  const latest = new Map<string, { entity: Entity; id: string; time: string; client: string }>();
  for (const e of entries) latest.set(`${e.entity}:${e.entity_id}`, { entity: e.entity, id: e.entity_id, time: e.time, client: e.client });
  const out: SyncRow[] = [];
  for (const l of latest.values()) {
    if (excludeClient && l.client === excludeClient) continue;
    out.push({ entity: l.entity, id: l.id, row: getRow(db, l.entity, l.id) ?? null, changedAt: l.time });
  }
  return out.sort(order);
}

/** What the server sends: changes since the cursor, or everything for 0 or a cursor older than the kept history. */
export function rowsSince(db: DB, since: number): SyncRow[] {
  const oldest = (db.prepare("SELECT MIN(seq) s FROM audit_log").get() as { s: number | null }).s;
  if (since <= 0 || (oldest !== null && since < oldest - 1)) return allRows(db);
  return changedRows(db, since);
}

/** Checks a row from the other side: known entity, its own id, only real columns. */
function clean(db: DB, r: SyncRow): SyncRow {
  if (!ENTITY_ORDER.includes(r.entity)) throw badRequest(`unknown entity ${String(r.entity)}`);
  if (typeof r.id !== "string" || !r.id) throw badRequest("every change needs an id");
  if (typeof r.changedAt !== "string" || Number.isNaN(Date.parse(r.changedAt))) throw badRequest("every change needs changedAt");
  if (r.row === null) return r;
  if (typeof r.row !== "object") throw badRequest("row must be an object or null");
  const cols = columns(db, TRACKED[r.entity].table);
  for (const k of Object.keys(r.row)) if (!cols.has(k)) throw badRequest(`${r.entity} has no column ${k}`);
  if (r.row.id !== r.id) throw badRequest("row id doesn't match");
  return r;
}

/**
 * Writes rows from the other side through `c` (so they're in History), unless
 * this side changed the same row more recently. Returns how many were applied.
 */
export function applyRows(c: Change, db: DB, rows: SyncRow[], keepNewerHere = true): { applied: number; skipped: number } {
  let applied = 0;
  let skipped = 0;
  for (const r of [...rows].map((x) => clean(db, x)).sort(order)) {
    if (keepNewerHere) {
      const here = lastChanged(db, r.entity, r.id);
      if (here && here.time > r.changedAt) {
        skipped++;
        continue;
      }
    }
    // A row whose parent is gone here (purged after 30 days in the bin) can't be kept.
    const parent = r.row && (r.entity === "event" ? ["calendar", r.row.calendar_id] : r.entity === "override" ? ["event", r.row.event_id] : null);
    if (parent && !getRow(db, parent[0] as Entity, String(parent[1]))) {
      skipped++;
      continue;
    }
    const cur = getRow(db, r.entity, r.id) ?? null;
    if (JSON.stringify(cur) === JSON.stringify(r.row)) continue;
    c.write(r.entity, r.id, r.row);
    applied++;
  }
  return { applied, skipped };
}

export function readSettings(db: DB): Record<string, string> {
  const rows = db.prepare("SELECT key, value FROM settings").all() as { key: string; value: string }[];
  return Object.fromEntries(rows.filter((r) => SYNCED_SETTINGS.includes(r.key)).map((r) => [r.key, r.value]));
}

export function writeSettings(db: DB, s: Record<string, string>) {
  for (const [k, v] of Object.entries(s)) {
    if (!SYNCED_SETTINGS.includes(k) || typeof v !== "string") continue;
    if (k === "timezone") setDefaultZone(db, v);
    else setSetting(db, k, v);
  }
}

/** The server's side of one sync: apply the phone's changes, then answer with everything new. */
export function serverSync(db: DB, c: Change, req: SyncRequest): SyncResponse {
  if (!Number.isInteger(req.since) || req.since < 0) throw badRequest("since must be a whole number, 0 or more");
  if (req.changes !== undefined && !Array.isArray(req.changes)) throw badRequest("changes must be a list");
  const { applied, skipped } = applyRows(c, db, req.changes ?? []);
  if (req.settings) writeSettings(db, req.settings);
  return { cursor: cursorOf(db), rows: rowsSince(db, req.since), settings: readSettings(db), applied, skipped };
}

// ---------- the phone's side ----------

const SYNC_CLIENT = "sync";

function state(db: DB, key: string): string | undefined {
  db.exec("CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  return (db.prepare("SELECT value FROM sync_state WHERE key = ?").get(key) as { value: string } | undefined)?.value;
}
function setState(db: DB, key: string, value: string) {
  db.prepare("INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

/** Forgets the sync position, so the next sync is a full one (after connecting to a different server). */
export function resetSyncState(db: DB) {
  state(db, "x");
  db.exec("DELETE FROM sync_state");
}

/** Whether this database has synced with a server before. */
export const hasSynced = (db: DB) => state(db, "server_cursor") !== undefined;

export interface ClientSyncResult {
  pushed: number;
  pulled: number;
  skipped: number;
}

/**
 * One sync from the phone: sends the rows changed here since the last sync and
 * applies what the server sends back. `send` posts a SyncRequest to the
 * server's /api/v1/sync and returns its answer. `runChange` wraps a function in
 * one recorded change (store.ts runChange with a client name).
 */
export async function clientSync(
  db: DB,
  send: (req: SyncRequest) => Promise<SyncResponse>,
  runChange: <T>(client: string, action: string, fn: (c: Change) => T) => T,
): Promise<ClientSyncResult> {
  const since = Number(state(db, "server_cursor") ?? 0);
  const pushedSeq = Number(state(db, "pushed_seq") ?? 0);
  const localMax = cursorOf(db);
  const changes = changedRows(db, pushedSeq, SYNC_CLIENT);
  const settingsNow = JSON.stringify(readSettings(db));
  const settingsChanged = state(db, "settings") !== undefined && state(db, "settings") !== settingsNow;

  const res = await send({ since, changes, ...(settingsChanged ? { settings: readSettings(db) } : {}) });

  // Changes made here while the request was out are newer, so applyRows keeps them.
  const { applied, skipped } = runChange(SYNC_CLIENT, "sync from server", (c) => applyRows(c, db, res.rows));
  db.transaction(() => {
    writeSettings(db, res.settings);
    setState(db, "server_cursor", String(res.cursor));
    setState(db, "pushed_seq", String(localMax));
    setState(db, "settings", JSON.stringify(readSettings(db)));
  })();
  return { pushed: changes.length, pulled: applied, skipped: res.skipped + skipped };
}
