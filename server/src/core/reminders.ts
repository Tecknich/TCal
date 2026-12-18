import { DateTime } from "luxon";
import type { DB } from "./sql.js";
import { birthdayOccurrences } from "./birthdays.js";
import { listOccurrences, spanOf } from "./events.js";
import { defaultZone } from "./settings.js";

export interface DueReminder {
  /** Stable id for scheduling a local notification. */
  id: string;
  fireAt: string;
  title: string;
  body: string;
  kind: "event" | "birthday";
  targetId: string;
  start: string;
}

/**
 * Reminders that fire in [from, to), soonest first, capped at `limit`. The
 * iPhone app schedules these as local notifications.
 */
export function upcomingReminders(db: DB, from: Date, to: Date, limit = 60): DueReminder[] {
  const tz = defaultZone(db);
  const out: DueReminder[] = [];
  // Look ahead far enough to catch the longest reminder offset (4 weeks for events, 60 days for birthdays).
  const horizon = new Date(to.getTime() + 61 * 86400_000);
  for (const o of listOccurrences(db, { from, to: horizon })) {
    const startMs = spanOf(o, tz)[0];
    for (const m of o.reminders) {
      const fire = startMs - m * 60000;
      if (fire < from.getTime() || fire >= to.getTime()) continue;
      out.push({
        id: `${o.id}#${m}`,
        fireAt: new Date(fire).toISOString(),
        title: o.title,
        body: o.allDay
          ? DateTime.fromISO(o.start, { zone: tz }).toFormat("cccc d LLLL")
          : DateTime.fromISO(o.start).setZone(o.timezone).toFormat("ccc d LLL, HH:mm") + (o.location ? ` · ${o.location}` : ""),
        kind: "event",
        targetId: o.eventId,
        start: o.start,
      });
    }
  }
  const rows = new Map(
    (db.prepare("SELECT id, reminder FROM birthdays WHERE deleted_at IS NULL").all() as { id: string; reminder: string | null }[]).map((r) => [r.id, r.reminder]),
  );
  for (const b of birthdayOccurrences(db, from, horizon)) {
    const raw = rows.get(b.birthdayId);
    if (!raw) continue;
    const r = JSON.parse(raw) as { daysBefore: number; time: string };
    const [h, mi] = r.time.split(":").map(Number);
    const fire = DateTime.fromISO(b.start, { zone: tz }).minus({ days: r.daysBefore }).set({ hour: h, minute: mi }).toMillis();
    if (fire < from.getTime() || fire >= to.getTime()) continue;
    out.push({
      id: `${b.id}#${r.daysBefore}`,
      fireAt: new Date(fire).toISOString(),
      title: b.title,
      body: r.daysBefore === 0 ? "Today" : `In ${r.daysBefore} day${r.daysBefore === 1 ? "" : "s"}, ${DateTime.fromISO(b.start).toFormat("cccc d LLLL")}`,
      kind: "birthday",
      targetId: b.birthdayId,
      start: b.start,
    });
  }
  return out.sort((a, b) => a.fireAt.localeCompare(b.fireAt)).slice(0, limit);
}
