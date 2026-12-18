import { DateTime } from "luxon";
import type { DB } from "../db.js";
import { badRequest } from "./errors.js";
import { listOccurrences } from "./events.js";
import { defaultZone } from "./settings.js";
import { assertZone, localIso } from "./time.js";

export interface FreeSlot {
  start: string;
  end: string;
  startLocal: string;
  endLocal: string;
  minutes: number;
}

export interface FreeTimeQuery {
  from: Date;
  to: Date;
  /** Minimum slot length in minutes. */
  duration: number;
  /** Daily search window, local HH:MM. Default 08:00-20:00. */
  dayStart?: string;
  dayEnd?: string;
  timezone?: string;
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$|^24:00$/;

/**
 * Free slots of at least `duration` minutes. Timed events on every calendar,
 * hidden ones included, count as busy; all-day events and birthdays do not.
 */
export function findFreeTime(db: DB, q: FreeTimeQuery): FreeSlot[] {
  const tz = assertZone(q.timezone ?? defaultZone(db));
  const dayStart = q.dayStart ?? "08:00";
  const dayEnd = q.dayEnd ?? "20:00";
  if (!HHMM.test(dayStart) || !HHMM.test(dayEnd) || dayEnd <= dayStart) throw badRequest("dayStart/dayEnd must be HH:MM with dayStart before dayEnd");
  if (!(q.duration > 0)) throw badRequest("duration must be a positive number of minutes");
  if (q.to.getTime() - q.from.getTime() > 92 * 86400_000) throw badRequest("search at most 92 days at a time");

  const busy = listOccurrences(db, { from: q.from, to: q.to })
    .filter((o) => !o.allDay)
    .map((o) => [new Date(o.start).getTime(), new Date(o.end).getTime()] as [number, number])
    .sort((a, b) => a[0] - b[0]);

  const slots: FreeSlot[] = [];
  const [sh, sm] = dayStart.split(":").map(Number);
  const [eh, em] = dayEnd.split(":").map(Number);
  let day = DateTime.fromJSDate(q.from).setZone(tz).startOf("day");
  const stop = DateTime.fromJSDate(q.to).setZone(tz);
  while (day < stop) {
    let winStart = day.set({ hour: sh, minute: sm }).toMillis();
    const winEnd = (eh === 24 ? day.plus({ days: 1 }) : day.set({ hour: eh, minute: em })).toMillis();
    winStart = Math.max(winStart, q.from.getTime());
    const end = Math.min(winEnd, q.to.getTime());
    let cursor = winStart;
    for (const [bs, be] of busy) {
      if (be <= cursor || bs >= end) continue;
      if (bs > cursor) push(cursor, bs);
      cursor = Math.max(cursor, be);
    }
    if (cursor < end) push(cursor, end);
    day = day.plus({ days: 1 });
  }
  return slots;

  function push(s: number, e: number) {
    const minutes = Math.floor((e - s) / 60000);
    if (minutes < q.duration) return;
    const start = new Date(s).toISOString();
    const end = new Date(e).toISOString();
    slots.push({ start, end, startLocal: localIso(start, tz), endLocal: localIso(end, tz), minutes });
  }
}
