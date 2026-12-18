import { randomUUID } from "node:crypto";
import { DateTime } from "luxon";
import type { DB } from "../db.js";
import { BIRTHDAYS_CALENDAR_ID } from "./calendars.js";
import { badRequest, notFound } from "./errors.js";
import { defaultZone, getSetting } from "./settings.js";
import { type Change, getRow, nowIso, type Row } from "./store.js";
import { addDays, daysBetween, todayIn } from "./time.js";

export interface BirthdayRow {
  id: string;
  name: string;
  month: number;
  day: number;
  year: number | null;
  notes: string;
  reminder: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  last_changed_by: string;
}

export interface BirthdayReminder {
  /** Days before the birthday; 0 = on the day. */
  daysBefore: number;
  /** Local time of day, HH:MM, in the calendar's timezone. */
  time: string;
}

export interface Birthday {
  id: string;
  name: string;
  month: number;
  day: number;
  year: number | null;
  notes: string;
  reminder: BirthdayReminder | null;
  /** Next date it is celebrated, today included. */
  nextDate: string;
  daysUntil: number;
  /** Age on nextDate, when the year is known. */
  turns: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface BirthdayInput {
  name?: string;
  month?: number;
  day?: number;
  year?: number | null;
  notes?: string;
  reminder?: BirthdayReminder | null;
}

export interface BirthdayOccurrence {
  id: string;
  kind: "birthday";
  birthdayId: string;
  calendarId: typeof BIRTHDAYS_CALENDAR_ID;
  title: string;
  name: string;
  allDay: true;
  start: string;
  end: string;
  age: number | null;
}

export const DEFAULT_REMINDER: BirthdayReminder = { daysBefore: 0, time: "09:00" };

const isLeap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

/** Date celebrated in `year`; 29 February falls on 28 February in other years. */
export function celebratedOn(b: { month: number; day: number }, year: number): string {
  const day = b.month === 2 && b.day === 29 && !isLeap(year) ? 28 : b.day;
  return `${year}-${String(b.month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function validate(b: { month: number; day: number; year: number | null; name: string; reminder: BirthdayReminder | null }) {
  if (!b.name.trim()) throw badRequest("name is required");
  if (!Number.isInteger(b.month) || b.month < 1 || b.month > 12) throw badRequest("month must be 1-12");
  const maxDay = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][b.month - 1];
  if (!Number.isInteger(b.day) || b.day < 1 || b.day > maxDay) throw badRequest(`day must be 1-${maxDay} for month ${b.month}`);
  if (b.year !== null) {
    const thisYear = new Date().getUTCFullYear();
    if (!Number.isInteger(b.year) || b.year < 1800 || b.year > thisYear) throw badRequest("year must be a past year, or null when unknown");
    if (b.month === 2 && b.day === 29 && !isLeap(b.year)) throw badRequest(`${b.year} has no 29 February`);
  }
  if (b.reminder) {
    const r = b.reminder;
    if (!Number.isInteger(r.daysBefore) || r.daysBefore < 0 || r.daysBefore > 60) throw badRequest("reminder.daysBefore must be 0-60");
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(r.time)) throw badRequest("reminder.time must be HH:MM");
  }
}

function toApi(r: BirthdayRow, today: string): Birthday {
  const y = Number(today.slice(0, 4));
  let next = celebratedOn(r, y);
  if (next < today) next = celebratedOn(r, y + 1);
  const nextYear = Number(next.slice(0, 4));
  return {
    id: r.id,
    name: r.name,
    month: r.month,
    day: r.day,
    year: r.year,
    notes: r.notes,
    reminder: r.reminder ? JSON.parse(r.reminder) : null,
    nextDate: next,
    daysUntil: daysBetween(today, next),
    turns: r.year === null ? null : nextYear - r.year,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function row(db: DB, id: string, includeDeleted = false): BirthdayRow {
  const r = getRow(db, "birthday", id) as BirthdayRow | undefined;
  if (!r || (!includeDeleted && r.deleted_at)) throw notFound("birthday");
  return r;
}

/** All birthdays, soonest first. */
export function listBirthdays(db: DB, q?: string): Birthday[] {
  const today = todayIn(defaultZone(db));
  let rows = db.prepare("SELECT * FROM birthdays WHERE deleted_at IS NULL").all() as BirthdayRow[];
  if (q) rows = rows.filter((r) => r.name.toLowerCase().includes(q.toLowerCase()));
  return rows.map((r) => toApi(r, today)).sort((a, b) => a.daysUntil - b.daysUntil || a.name.localeCompare(b.name));
}

export function getBirthday(db: DB, id: string): Birthday {
  return toApi(row(db, id), todayIn(defaultZone(db)));
}

export function createBirthday(c: Change, db: DB, input: BirthdayInput): Birthday {
  const t = nowIso();
  const r: BirthdayRow = {
    id: randomUUID(),
    name: (input.name ?? "").trim(),
    month: input.month as number,
    day: input.day as number,
    year: input.year ?? null,
    notes: input.notes ?? "",
    reminder: JSON.stringify(input.reminder === undefined ? DEFAULT_REMINDER : input.reminder),
    created_at: t,
    updated_at: t,
    deleted_at: null,
    last_changed_by: c.client,
  };
  if (input.reminder === null) r.reminder = null;
  validate({ ...r, reminder: input.reminder === undefined ? DEFAULT_REMINDER : input.reminder });
  c.write("birthday", r.id, r as unknown as Row);
  return getBirthday(db, r.id);
}

export function updateBirthday(c: Change, db: DB, id: string, p: BirthdayInput): Birthday {
  const cur = row(db, id);
  const next: BirthdayRow = {
    ...cur,
    name: p.name?.trim() ?? cur.name,
    month: p.month ?? cur.month,
    day: p.day ?? cur.day,
    year: p.year === undefined ? cur.year : p.year,
    notes: p.notes ?? cur.notes,
    reminder: p.reminder === undefined ? cur.reminder : p.reminder === null ? null : JSON.stringify(p.reminder),
    updated_at: nowIso(),
    last_changed_by: c.client,
  };
  validate({ ...next, reminder: next.reminder ? JSON.parse(next.reminder) : null });
  c.write("birthday", id, next as unknown as Row);
  return getBirthday(db, id);
}

export function deleteBirthday(c: Change, db: DB, id: string) {
  const cur = row(db, id);
  const t = nowIso();
  c.write("birthday", id, { ...cur, deleted_at: t, updated_at: t, last_changed_by: c.client } as unknown as Row);
}

export function restoreBirthday(c: Change, db: DB, id: string): Birthday {
  const cur = row(db, id, true);
  if (cur.deleted_at) c.write("birthday", id, { ...cur, deleted_at: null, updated_at: nowIso(), last_changed_by: c.client } as unknown as Row);
  return getBirthday(db, id);
}

export function birthdayTitle(name: string, age: number | null): string {
  const possessive = name.endsWith("s") ? `${name}'` : `${name}'s`;
  return age !== null && age > 0 ? `${possessive} birthday (${age})` : `${possessive} birthday`;
}

/**
 * Birthday entries overlapping [from, to). Shown whether or not the Birthdays
 * calendar is visible; clients hide them like any hidden calendar.
 */
export function birthdayOccurrences(db: DB, from: Date, to: Date, q?: string): BirthdayOccurrence[] {
  const tz = defaultZone(db);
  const first = DateTime.fromJSDate(from).setZone(tz).toISODate()!;
  const last = DateTime.fromJSDate(new Date(to.getTime() - 1)).setZone(tz).toISODate()!;
  const rows = listBirthdays(db, q);
  const out: BirthdayOccurrence[] = [];
  for (let y = Number(first.slice(0, 4)); y <= Number(last.slice(0, 4)); y++) {
    for (const b of rows) {
      const date = celebratedOn(b, y);
      if (date < first || date > last) continue;
      if (b.year !== null && y < b.year) continue;
      const age = b.year === null ? null : y - b.year;
      out.push({
        id: `birthday:${b.id}:${y}`,
        kind: "birthday",
        birthdayId: b.id,
        calendarId: BIRTHDAYS_CALENDAR_ID,
        title: birthdayTitle(b.name, age),
        name: b.name,
        allDay: true,
        start: date,
        end: addDays(date, 1),
        age,
      });
    }
  }
  return out.sort((a, b) => a.start.localeCompare(b.start) || a.name.localeCompare(b.name));
}

export function birthdaysVisible(db: DB): boolean {
  return getSetting(db, "birthdays_visible") === "1";
}
