import { randomUUID } from "node:crypto";
import type { DB } from "../db.js";

/** Tables whose rows are tracked in the audit log and can be reverted. */
export const TRACKED = {
  calendar: { table: "calendars" },
  event: { table: "events" },
  override: { table: "event_overrides" },
  birthday: { table: "birthdays" },
} as const;
export type Entity = keyof typeof TRACKED;

export type Row = Record<string, unknown>;

export function nowIso(): string {
  return new Date().toISOString();
}

export function getRow(db: DB, entity: Entity, id: string): Row | undefined {
  return db.prepare(`SELECT * FROM ${TRACKED[entity].table} WHERE id = ?`).get(id) as Row | undefined;
}

/** Write a full row (upsert, so child rows keep their references) or delete it when row is null. */
export function putRow(db: DB, entity: Entity, id: string, row: Row | null) {
  const table = TRACKED[entity].table;
  if (row === null) {
    db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id);
    return;
  }
  const cols = Object.keys(row);
  db.prepare(
    `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map((c) => "@" + c).join(", ")})
     ON CONFLICT(id) DO UPDATE SET ${cols.filter((c) => c !== "id").map((c) => `${c} = excluded.${c}`).join(", ")}`,
  ).run(row);
}

/**
 * One logical change made by one client. Every row it writes goes through
 * `write`, which records before/after in the audit log under one change id,
 * so the whole change can be listed in History and reverted as a unit.
 */
export class Change {
  readonly id = randomUUID();
  readonly time = nowIso();
  touched = 0;
  constructor(
    private db: DB,
    readonly client: string,
    readonly action: string,
  ) {}

  write(entity: Entity, id: string, after: Row | null, refId?: string) {
    const before = getRow(this.db, entity, id) ?? null;
    if (before === null && after === null) return;
    putRow(this.db, entity, id, after);
    const ref =
      refId ??
      (entity === "override" ? String((after ?? before)!.event_id) : id);
    this.db
      .prepare(
        `INSERT INTO audit_log (change_id, time, client, action, entity, entity_id, ref_id, before, after)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        this.id,
        this.time,
        this.client,
        this.action,
        entity,
        id,
        ref,
        before ? JSON.stringify(before) : null,
        after ? JSON.stringify(after) : null,
      );
    this.touched++;
  }
}

export function runChange<T>(db: DB, client: string, action: string, fn: (c: Change) => T): T {
  return db.transaction(() => fn(new Change(db, client, action)))();
}
