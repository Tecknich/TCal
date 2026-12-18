import type { DB } from "./sql.js";
import { badRequest, notFound } from "./errors.js";
import { type Change, type Entity, type Row } from "./store.js";

export interface HistoryEntry {
  id: string;
  time: string;
  client: string;
  action: string;
  summary: string;
  items: { entity: Entity; id: string; before: Row | null; after: Row | null }[];
}

interface AuditRow {
  seq: number;
  change_id: string;
  time: string;
  client: string;
  action: string;
  entity: Entity;
  entity_id: string;
  ref_id: string;
  before: string | null;
  after: string | null;
}

function label(r: Row | null): string {
  if (!r) return "";
  return String(r.title ?? r.name ?? "");
}

function summarise(rows: AuditRow[]): string {
  const main = rows.find((r) => r.entity !== "override") ?? rows[0];
  const before = main.before ? (JSON.parse(main.before) as Row) : null;
  const after = main.after ? (JSON.parse(main.after) as Row) : null;
  const name = label(after) || label(before);
  return name ? `${rows[0].action}: ${name}` : rows[0].action;
}

/** Recent changes, newest first. */
export function listHistory(db: DB, limit = 50, before?: number): HistoryEntry[] {
  const ids = db
    .prepare(
      `SELECT change_id, MAX(seq) s FROM audit_log ${before ? "WHERE seq < ?" : ""} GROUP BY change_id ORDER BY s DESC LIMIT ?`,
    )
    .all(...(before ? [before, limit] : [limit])) as { change_id: string }[];
  return ids.map(({ change_id }) => getChange(db, change_id));
}

export function getChange(db: DB, changeId: string): HistoryEntry {
  const rows = db.prepare("SELECT * FROM audit_log WHERE change_id = ? ORDER BY seq").all(changeId) as AuditRow[];
  if (!rows.length) throw notFound("change");
  return {
    id: changeId,
    time: rows[0].time,
    client: rows[0].client,
    action: rows[0].action,
    summary: summarise(rows),
    items: rows.map((r) => ({
      entity: r.entity,
      id: r.entity_id,
      before: r.before ? JSON.parse(r.before) : null,
      after: r.after ? JSON.parse(r.after) : null,
    })),
  };
}

/**
 * Puts every row touched by a change back to its state before the change.
 * The revert is itself a change, so it can be reverted too. Rows that were
 * changed again afterwards are put back as well: revert is "go back to how
 * it was", not a merge.
 */
export function revertChange(c: Change, db: DB, changeId: string) {
  const entry = getChange(db, changeId);
  // Parents first when restoring, children first when removing.
  const order: Entity[] = ["calendar", "event", "birthday", "override"];
  const items = [...entry.items].reverse();
  const toRemove = items.filter((i) => i.before === null).sort((a, b) => order.indexOf(b.entity) - order.indexOf(a.entity));
  const toRestore = items.filter((i) => i.before !== null).sort((a, b) => order.indexOf(a.entity) - order.indexOf(b.entity));
  const seen = new Set<string>();
  for (const i of [...toRestore, ...toRemove]) {
    const k = `${i.entity}:${i.id}`;
    if (seen.has(k)) continue;
    seen.add(k);
    if (i.before === null && i.entity === "event") {
      // Removing an event created by the change: drop its overrides first.
      for (const o of db.prepare("SELECT id FROM event_overrides WHERE event_id = ?").all(i.id) as { id: string }[]) {
        c.write("override", o.id, null);
      }
    }
    c.write(i.entity, i.id, i.before);
  }
  if (c.touched === 0) throw badRequest("nothing to revert");
}

export interface ChangesSince {
  cursor: number;
  events: string[];
  birthdays: string[];
  calendars: string[];
}

/** Ids changed after `since` (an audit sequence number), for client refresh. */
export function changesSince(db: DB, since: number): ChangesSince {
  const rows = db.prepare("SELECT seq, entity, ref_id FROM audit_log WHERE seq > ? ORDER BY seq").all(since) as {
    seq: number;
    entity: Entity;
    ref_id: string;
  }[];
  const cur = (db.prepare("SELECT COALESCE(MAX(seq), 0) s FROM audit_log").get() as { s: number }).s;
  const ev = new Set<string>();
  const bd = new Set<string>();
  const cal = new Set<string>();
  for (const r of rows) {
    if (r.entity === "event" || r.entity === "override") ev.add(r.ref_id);
    else if (r.entity === "birthday") bd.add(r.ref_id);
    else cal.add(r.ref_id);
  }
  return { cursor: cur, events: [...ev], birthdays: [...bd], calendars: [...cal] };
}
