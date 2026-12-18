import type { DB } from "./sql.js";
import { assertZone } from "./time.js";

const DEFAULTS: Record<string, () => string> = {
  timezone: () => globalThis.process?.env?.TCAL_TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
  birthdays_color: () => "#e67c73",
  birthdays_visible: () => "1",
  birthdays_name: () => "Birthdays",
  holidays_color: () => "#0b8043",
  holidays_visible: () => "1",
  holidays_name: () => "US Holidays",
};

export function getSetting(db: DB, key: string): string | undefined {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value ?? DEFAULTS[key]?.();
}

export function setSetting(db: DB, key: string, value: string) {
  db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

export function defaultZone(db: DB): string {
  return getSetting(db, "timezone")!;
}

export function setDefaultZone(db: DB, tz: string) {
  setSetting(db, "timezone", assertZone(tz));
}
