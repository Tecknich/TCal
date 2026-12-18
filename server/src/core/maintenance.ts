import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { DB } from "../db.js";

const DAY = 86400_000;

/** Removes soft-deleted items after 30 days and old history after 180 days. */
export function purge(db: DB, now = Date.now()) {
  const cutoff = new Date(now - 30 * DAY).toISOString();
  db.transaction(() => {
    db.prepare(
      "DELETE FROM event_overrides WHERE event_id IN (SELECT id FROM events WHERE deleted_at IS NOT NULL AND deleted_at < ?)",
    ).run(cutoff);
    db.prepare("DELETE FROM events WHERE deleted_at IS NOT NULL AND deleted_at < ?").run(cutoff);
    db.prepare("DELETE FROM birthdays WHERE deleted_at IS NOT NULL AND deleted_at < ?").run(cutoff);
    db.prepare(
      `DELETE FROM event_overrides WHERE event_id IN (SELECT e.id FROM events e JOIN calendars c ON c.id = e.calendar_id WHERE c.deleted_at IS NOT NULL AND c.deleted_at < ?)`,
    ).run(cutoff);
    db.prepare(
      "DELETE FROM events WHERE calendar_id IN (SELECT id FROM calendars WHERE deleted_at IS NOT NULL AND deleted_at < ?)",
    ).run(cutoff);
    db.prepare("DELETE FROM calendars WHERE deleted_at IS NOT NULL AND deleted_at < ?").run(cutoff);
    db.prepare("DELETE FROM audit_log WHERE time < ?").run(new Date(now - 180 * DAY).toISOString());
    db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(new Date(now).toISOString());
  })();
}

/** Writes a consistent snapshot to dir/tcal-YYYY-MM-DD.db and keeps the newest `keep`. */
export async function snapshot(db: DB, dir: string, keep = 14) {
  mkdirSync(dir, { recursive: true });
  const name = `tcal-${new Date().toISOString().slice(0, 10)}.db`;
  await db.backup(join(dir, name));
  const files = readdirSync(dir).filter((f) => /^tcal-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort();
  for (const f of files.slice(0, Math.max(0, files.length - keep))) rmSync(join(dir, f));
}
