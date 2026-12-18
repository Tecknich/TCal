// The calendar part of the REST API (/api/v1) as a plain function, without
// HTTP. The iPhone app's standalone mode runs it on the phone against its own
// database, so the web app works the same with or without a server. The server
// serves the same routes through Fastify (http/app.ts); a parity test
// (test/dataApi.test.ts) keeps the two in step. Sign-in, tokens and MCP are
// server-only and not here.
import { listAgenda } from "./agenda.js";
import { createBirthday, deleteBirthday, getBirthday, listBirthdays, restoreBirthday, updateBirthday } from "./birthdays.js";
import {
  BIRTHDAYS_CALENDAR_ID,
  BUILTIN_CALENDAR_IDS,
  HOLIDAYS_CALENDAR_ID,
  createCalendar,
  deleteCalendar,
  getCalendar,
  listCalendars,
  updateCalendar,
} from "./calendars.js";
import { AppError, badRequest, notFound } from "./errors.js";
import { createEvent, deleteEvent, getEvent, restoreEvent, splitOccurrenceId, updateEvent } from "./events.js";
import { findFreeTime } from "./freebusy.js";
import { changesSince, listHistory, revertChange } from "./history.js";
import { exportIcs, importIcs } from "./ical.js";
import { upcomingReminders } from "./reminders.js";
import { defaultZone, setDefaultZone } from "./settings.js";
import type { DB } from "./sql.js";
import { runChange } from "./store.js";
import { parseBound } from "./time.js";

export const MAX_RANGE_DAYS = 400;

export interface DataRequest {
  method: string;
  /** Path below /api/v1, without the query, e.g. "/events/abc". */
  path: string;
  query?: Record<string, string | undefined>;
  body?: unknown;
  /** Who made the change, for history (e.g. "device:iPhone"). */
  client: string;
}

/** Parses a from/to pair like the server does; fallbackDays is used when both are missing. */
export function parseRange(db: DB, q: { from?: string; to?: string }, fallbackDays?: [number, number]) {
  const tz = defaultZone(db);
  if (!(q.from && q.to)) {
    if (!fallbackDays) throw badRequest("from and to are required");
    return { from: new Date(Date.now() + fallbackDays[0] * 86400_000), to: new Date(Date.now() + fallbackDays[1] * 86400_000) };
  }
  const from = parseBound(q.from, tz, "from");
  const to = parseBound(q.to, tz, "to");
  if (to <= from) throw badRequest("to must be after from");
  if (to.getTime() - from.getTime() > MAX_RANGE_DAYS * 86400_000) throw badRequest(`range is limited to ${MAX_RANGE_DAYS} days`);
  return { from, to };
}

const int = (s: string | undefined, name: string, min: number, max: number): number | undefined => {
  if (s === undefined || s === "") return undefined;
  const n = Number(s);
  if (!Number.isInteger(n) || n < min || n > max) throw badRequest(`${name} must be a whole number from ${min} to ${max}`);
  return n;
};

type Handler = (db: DB, r: DataRequest, id: string) => unknown;

const ROUTES: [string, RegExp, Handler][] = [
  ["GET", /^\/settings$/, (db) => ({ timezone: defaultZone(db) })],
  [
    "PATCH",
    /^\/settings$/,
    (db, r) => {
      const tz = (r.body as { timezone?: string } | undefined)?.timezone;
      if (tz) setDefaultZone(db, tz);
      return { timezone: defaultZone(db) };
    },
  ],

  ["GET", /^\/calendars$/, (db) => ({ items: listCalendars(db) })],
  ["POST", /^\/calendars$/, (db, r) => runChange(db, r.client, "create calendar", (c) => createCalendar(c, db, r.body as never))],
  ["GET", /^\/calendars\/([^/]+)$/, (db, _r, id) => getCalendar(db, id)],
  ["PATCH", /^\/calendars\/([^/]+)$/, (db, r, id) => runChange(db, r.client, "update calendar", (c) => updateCalendar(c, db, id, r.body as never))],
  [
    "DELETE",
    /^\/calendars\/([^/]+)$/,
    (db, r, id) => {
      runChange(db, r.client, "delete calendar", (c) => deleteCalendar(c, db, id));
      return { ok: true };
    },
  ],

  [
    "GET",
    /^\/events$/,
    (db, r) => {
      const q = r.query ?? {};
      const { from, to } = parseRange(db, q, q.q ? [-365, 730] : undefined);
      const ids = q.calendar?.split(",").map((s) => s.trim()).filter(Boolean);
      return { items: listAgenda(db, { from, to, calendarIds: ids, q: q.q }) };
    },
  ],
  ["POST", /^\/events$/, (db, r) => runChange(db, r.client, "create event", (c) => createEvent(c, db, r.body as never))],
  ["GET", /^\/events\/([^/]+)$/, (db, _r, id) => getEvent(db, splitOccurrenceId(id).eventId)],
  [
    "PATCH",
    /^\/events\/([^/]+)$/,
    (db, r, id) => {
      const { eventId, target } = eventTarget(r, id);
      return runChange(db, r.client, "update event", (c) => updateEvent(c, db, eventId, r.body as never, target));
    },
  ],
  [
    "DELETE",
    /^\/events\/([^/]+)$/,
    (db, r, id) => {
      const { eventId, target } = eventTarget(r, id);
      runChange(db, r.client, "delete event", (c) => deleteEvent(c, db, eventId, target));
      return { ok: true };
    },
  ],
  ["POST", /^\/events\/([^/]+)\/restore$/, (db, r, id) => runChange(db, r.client, "restore event", (c) => restoreEvent(c, db, id))],

  [
    "GET",
    /^\/freebusy$/,
    (db, r) => {
      const q = r.query ?? {};
      const { from, to } = parseRange(db, q);
      const duration = int(q.duration, "duration", 1, 100_000);
      if (!duration) throw badRequest("duration is required");
      return { items: findFreeTime(db, { from, to, duration, dayStart: q.dayStart, dayEnd: q.dayEnd, timezone: q.timezone }) };
    },
  ],

  ["GET", /^\/birthdays$/, (db, r) => ({ items: listBirthdays(db, r.query?.q) })],
  ["POST", /^\/birthdays$/, (db, r) => runChange(db, r.client, "add birthday", (c) => createBirthday(c, db, r.body as never))],
  ["GET", /^\/birthdays\/([^/]+)$/, (db, _r, id) => getBirthday(db, id)],
  ["PATCH", /^\/birthdays\/([^/]+)$/, (db, r, id) => runChange(db, r.client, "update birthday", (c) => updateBirthday(c, db, id, r.body as never))],
  [
    "DELETE",
    /^\/birthdays\/([^/]+)$/,
    (db, r, id) => {
      runChange(db, r.client, "delete birthday", (c) => deleteBirthday(c, db, id));
      return { ok: true };
    },
  ],
  ["POST", /^\/birthdays\/([^/]+)\/restore$/, (db, r, id) => runChange(db, r.client, "restore birthday", (c) => restoreBirthday(c, db, id))],

  [
    "GET",
    /^\/reminders$/,
    (db, r) => {
      const q = r.query ?? {};
      const { from, to } = parseRange(db, q, [0, 30]);
      return { items: upcomingReminders(db, from, to, int(q.limit, "limit", 1, 500) ?? 60) };
    },
  ],

  [
    "POST",
    /^\/import$/,
    (db, r) => {
      let calendarId = r.query?.calendarId;
      let ics: string;
      if (typeof r.body === "string") ics = r.body;
      else {
        const b = (r.body ?? {}) as { calendarId?: string; ics?: string };
        ics = b.ics ?? "";
        calendarId = b.calendarId ?? calendarId;
      }
      if (!calendarId) throw badRequest("calendarId is required");
      if (!ics.trim()) throw badRequest("the .ics file is empty");
      return runChange(db, r.client, "import", (c) => importIcs(c, db, calendarId!, ics));
    },
  ],
  [
    "GET",
    /^\/export\.ics$/,
    (db, r) => {
      const ids = r.query?.calendar?.split(",").filter(Boolean);
      const evCals = ids?.filter((i) => !BUILTIN_CALENDAR_IDS.includes(i));
      return exportIcs(db, {
        calendarIds: evCals?.length ? evCals : ids ? ["__none__"] : undefined,
        birthdays: !ids || ids.includes(BIRTHDAYS_CALENDAR_ID),
        holidays: !!ids?.includes(HOLIDAYS_CALENDAR_ID),
      });
    },
  ],

  ["GET", /^\/history$/, (db, r) => ({ items: listHistory(db, int(r.query?.limit, "limit", 1, 200) ?? 50) })],
  [
    "POST",
    /^\/history\/([^/]+)\/revert$/,
    (db, r, id) => {
      runChange(db, r.client, "revert", (c) => revertChange(c, db, id));
      return { ok: true };
    },
  ],
  [
    "GET",
    /^\/changes$/,
    (db, r) => {
      const since = int(r.query?.since, "since", 0, Number.MAX_SAFE_INTEGER);
      if (since === undefined) throw badRequest("since is required");
      return changesSince(db, since);
    },
  ],
];

function eventTarget(r: DataRequest, id: string) {
  const { eventId, occurrence } = splitOccurrenceId(id);
  const scope = r.query?.scope;
  if (scope !== undefined && scope !== "this" && scope !== "following" && scope !== "all") throw badRequest("scope must be this, following or all");
  return { eventId, target: { scope: scope as "this" | "following" | "all" | undefined, occurrence: r.query?.occurrence ?? occurrence } };
}

/**
 * Handles one API request against the database. Returns the JSON body (or the
 * .ics text for /export.ics); throws AppError like the server does.
 */
export function handleDataRequest(db: DB, r: DataRequest): unknown {
  const method = r.method.toUpperCase();
  let pathMatched = false;
  for (const [m, re, fn] of ROUTES) {
    const match = re.exec(r.path);
    if (!match) continue;
    pathMatched = true;
    if (m !== method) continue;
    return fn(db, r, match[1] ? decodeURIComponent(match[1]) : "");
  }
  if (pathMatched) throw new AppError(405, "method_not_allowed", `${method} is not allowed on ${r.path}`);
  throw notFound(`route ${r.path}`);
}
