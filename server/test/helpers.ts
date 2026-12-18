import { openDb, type DB } from "../src/db.js";
import { ensureDefaultCalendar, listCalendars } from "../src/core/calendars.js";
import { setDefaultZone } from "../src/core/settings.js";
import { type Change, runChange } from "../src/core/store.js";

export function freshDb(tz = "Europe/London"): { db: DB; cal: string; run: <T>(fn: (c: Change) => T, action?: string) => T } {
  const db = openDb(":memory:");
  setDefaultZone(db, tz);
  ensureDefaultCalendar(db);
  const cal = listCalendars(db)[0].id;
  return { db, cal, run: (fn, action = "test") => runChange(db, "test", action, fn) };
}

export const d = (s: string) => new Date(s);
