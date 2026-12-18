import { randomUUID } from "node:crypto";
import type { DB } from "../db.js";
import { badRequest, notFound } from "./errors.js";
import { getSetting, setSetting } from "./settings.js";
import { type Change, getRow, nowIso, type Row } from "./store.js";

export const BIRTHDAYS_CALENDAR_ID = "birthdays";
export const HOLIDAYS_CALENDAR_ID = "holidays";
/** Built-in calendars: their entries are generated, not stored as events. */
export const BUILTIN_CALENDAR_IDS: readonly string[] = [BIRTHDAYS_CALENDAR_ID, HOLIDAYS_CALENDAR_ID];
const BUILTIN_NAMES: Record<string, string> = { [BIRTHDAYS_CALENDAR_ID]: "Birthdays", [HOLIDAYS_CALENDAR_ID]: "US Holidays" };
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export interface Calendar {
  id: string;
  name: string;
  color: string;
  visible: boolean;
  sortOrder: number;
  builtin: boolean;
}

function toApi(r: Row): Calendar {
  return {
    id: r.id as string,
    name: r.name as string,
    color: r.color as string,
    visible: !!r.visible,
    sortOrder: r.sort_order as number,
    builtin: false,
  };
}

/** A built-in calendar; its name, colour and visibility are kept in settings under `<id>_name` and so on. */
function builtinCalendar(db: DB, id: string): Calendar {
  return {
    id,
    name: getSetting(db, `${id}_name`)!,
    color: getSetting(db, `${id}_color`)!,
    visible: getSetting(db, `${id}_visible`) === "1",
    sortOrder: 10_000 + BUILTIN_CALENDAR_IDS.indexOf(id),
    builtin: true,
  };
}

export function ensureDefaultCalendar(db: DB) {
  const n = (db.prepare("SELECT COUNT(*) n FROM calendars").get() as { n: number }).n;
  if (n === 0) {
    const t = nowIso();
    db.prepare(
      "INSERT INTO calendars (id, name, color, visible, sort_order, created_at, updated_at) VALUES (?, ?, ?, 1, 0, ?, ?)",
    ).run(randomUUID(), "Personal", "#039be5", t, t);
  }
}

export function listCalendars(db: DB): Calendar[] {
  const rows = db.prepare("SELECT * FROM calendars WHERE deleted_at IS NULL ORDER BY sort_order, name").all() as Row[];
  return [...rows.map(toApi), ...BUILTIN_CALENDAR_IDS.map((id) => builtinCalendar(db, id))];
}

export function getCalendar(db: DB, id: string): Calendar {
  if (BUILTIN_CALENDAR_IDS.includes(id)) return builtinCalendar(db, id);
  const r = getRow(db, "calendar", id);
  if (!r || r.deleted_at) throw notFound("calendar");
  return toApi(r);
}

/** A calendar events can be written to. */
export function assertWritableCalendar(db: DB, id: string) {
  if (id === BIRTHDAYS_CALENDAR_ID) throw badRequest("events cannot be added to the Birthdays calendar; add a birthday instead");
  if (id === HOLIDAYS_CALENDAR_ID) throw badRequest("the US Holidays calendar is built in and read-only; add the event to another calendar");
  getCalendar(db, id);
}

export interface CalendarInput {
  name?: string;
  color?: string;
  visible?: boolean;
  sortOrder?: number;
}

function check(input: CalendarInput) {
  if (input.name !== undefined && !input.name.trim()) throw badRequest("name must not be empty");
  if (input.color !== undefined && !COLOR_RE.test(input.color)) throw badRequest("color must look like #1a73e8");
}

export function createCalendar(c: Change, db: DB, input: CalendarInput): Calendar {
  check(input);
  if (!input.name) throw badRequest("name is required");
  const id = randomUUID();
  const t = nowIso();
  const max = (db.prepare("SELECT COALESCE(MAX(sort_order), -1) m FROM calendars").get() as { m: number }).m;
  c.write("calendar", id, {
    id,
    name: input.name.trim(),
    color: input.color ?? "#33b679",
    visible: input.visible === false ? 0 : 1,
    sort_order: input.sortOrder ?? max + 1,
    created_at: t,
    updated_at: t,
    deleted_at: null,
  });
  return getCalendar(db, id);
}

export function updateCalendar(c: Change, db: DB, id: string, input: CalendarInput): Calendar {
  check(input);
  if (BUILTIN_CALENDAR_IDS.includes(id)) {
    if (input.name !== undefined) setSetting(db, `${id}_name`, input.name.trim());
    if (input.color !== undefined) setSetting(db, `${id}_color`, input.color);
    if (input.visible !== undefined) setSetting(db, `${id}_visible`, input.visible ? "1" : "0");
    return builtinCalendar(db, id);
  }
  const r = getRow(db, "calendar", id);
  if (!r || r.deleted_at) throw notFound("calendar");
  c.write("calendar", id, {
    ...r,
    name: input.name?.trim() ?? r.name,
    color: input.color ?? r.color,
    visible: input.visible === undefined ? r.visible : input.visible ? 1 : 0,
    sort_order: input.sortOrder ?? r.sort_order,
    updated_at: nowIso(),
  });
  return getCalendar(db, id);
}

export function deleteCalendar(c: Change, db: DB, id: string) {
  if (BUILTIN_CALENDAR_IDS.includes(id)) throw badRequest(`the ${BUILTIN_NAMES[id]} calendar cannot be deleted; hide it instead`);
  const r = getRow(db, "calendar", id);
  if (!r || r.deleted_at) throw notFound("calendar");
  const live = (db.prepare("SELECT COUNT(*) n FROM calendars WHERE deleted_at IS NULL").get() as { n: number }).n;
  if (live <= 1) throw badRequest("cannot delete the last calendar");
  c.write("calendar", id, { ...r, deleted_at: nowIso(), updated_at: nowIso() });
}
