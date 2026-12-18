import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { DB } from "../db.js";
import type { Principal } from "../core/auth.js";
import { listAgenda } from "../core/agenda.js";
import {
  type Birthday,
  type BirthdayOccurrence,
  createBirthday,
  deleteBirthday,
  listBirthdays,
  restoreBirthday,
  updateBirthday,
} from "../core/birthdays.js";
import { BIRTHDAYS_CALENDAR_ID, HOLIDAYS_CALENDAR_ID, listCalendars } from "../core/calendars.js";
import { AppError, badRequest } from "../core/errors.js";
import {
  createEvent,
  deleteEvent,
  type EventDetail,
  getEvent,
  getOccurrence,
  type Occurrence,
  restoreEvent,
  splitOccurrenceId,
  updateEvent,
} from "../core/events.js";
import { findFreeTime } from "../core/freebusy.js";
import type { HolidayOccurrence } from "../core/holidays.js";
import { defaultZone } from "../core/settings.js";
import { runChange } from "../core/store.js";
import { addDays, describeDate, describeInstant, parseBound, todayIn } from "../core/time.js";
import { DateTime } from "luxon";

/**
 * The MCP server at /mcp (streamable HTTP, stateless: one server per request).
 * Tools are a thin layer over the same core functions the REST API uses, so
 * the two cannot drift apart. Every change is recorded as made by the token.
 */

const MAX_RANGE_DAYS = 400;
const VERSION = "1.0.0";

const INSTRUCTIONS = `Personal calendar of the owner. Times you send without an offset (2026-12-17T09:00) are wall-clock time in the calendar's timezone, or in the event's timezone if you pass one. All-day events use dates (2026-12-17) and their end date is exclusive. Results describe every time with its weekday and timezone; trust those over your own date arithmetic. Call list_calendars first to learn today's date, the timezone and the calendar ids. Deletes are soft and can be undone within 30 days with restore_event or restore_birthday. Birthdays live in their own list (list_birthdays) and also appear on the calendar. US holidays (federal holidays and common observances) appear on the built-in read-only "holidays" calendar.`;

export function mcpServer(db: DB, principal: Principal): McpServer {
  const server = new McpServer({ name: "tcal", title: "Calendar", version: VERSION }, { instructions: INSTRUCTIONS });
  const canWrite = principal.scope === "read-write";
  const tz = () => defaultZone(db);
  const change = <T>(action: string, fn: Parameters<typeof runChange<T>>[3]) => runChange(db, principal.client, action, fn);

  const read = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;
  const write = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;
  const destroy = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } as const;

  // ---------- shapes shown to the agent ----------
  const when = (o: { allDay: boolean; start: string; end: string; timezone?: string }) => {
    if (o.allDay) {
      const last = addDays(o.end, -1);
      return last === o.start ? `${describeDate(o.start)} (all day)` : `${describeDate(o.start)} to ${describeDate(last)} (all day)`;
    }
    const zone = o.timezone ?? tz();
    const s = describeInstant(o.start, zone);
    const sameDay = DateTime.fromISO(o.start).setZone(zone).hasSame(DateTime.fromISO(o.end).setZone(zone), "day");
    const e = sameDay ? DateTime.fromISO(o.end, { zone: "utc" }).setZone(zone).toFormat("HH:mm") : describeInstant(o.end, zone);
    return sameDay ? s.replace(` (${zone})`, `–${e} (${zone})`) : `${s} to ${e}`;
  };
  const occ = (o: Occurrence) => ({
    id: o.id,
    eventId: o.eventId,
    title: o.title,
    when: when(o),
    calendarId: o.calendarId,
    allDay: o.allDay,
    start: o.allDay ? o.start : o.startLocal,
    end: o.allDay ? o.end : o.endLocal,
    timezone: o.allDay ? undefined : o.timezone,
    ...(o.location ? { location: o.location } : {}),
    ...(o.notes ? { notes: o.notes } : {}),
    ...(o.recurring ? { recurring: true, rrule: o.rrule, occurrence: o.occurrence } : {}),
    ...(o.reminders.length ? { remindersMinutesBefore: o.reminders } : {}),
  });
  const bocc = (b: BirthdayOccurrence) => ({
    id: b.id,
    birthdayId: b.birthdayId,
    title: b.title,
    when: when(b),
    calendarId: BIRTHDAYS_CALENDAR_ID,
    allDay: true,
    start: b.start,
    end: b.end,
  });
  const hocc = (h: HolidayOccurrence) => ({
    id: h.id,
    title: h.title,
    when: when(h),
    calendarId: HOLIDAYS_CALENDAR_ID,
    allDay: true,
    start: h.start,
    end: h.end,
    holidayType: h.holidayType === "federal" ? "US federal holiday" : "observance (not a day off)",
  });
  const detail = (e: EventDetail) => ({
    id: e.id,
    title: e.title,
    when: when(e),
    calendarId: e.calendarId,
    allDay: e.allDay,
    start: e.allDay ? e.start : e.startLocal,
    end: e.allDay ? e.end : e.endLocal,
    timezone: e.allDay ? undefined : e.timezone,
    location: e.location,
    notes: e.notes,
    rrule: e.rrule,
    remindersMinutesBefore: e.reminders,
    ...(e.exceptions.length ? { exceptions: e.exceptions } : {}),
    lastChangedBy: e.lastChangedBy,
    updatedAt: e.updatedAt,
  });
  const bday = (b: Birthday) => ({
    id: b.id,
    name: b.name,
    birthday: `${String(b.month).padStart(2, "0")}-${String(b.day).padStart(2, "0")}${b.year ? ` (born ${b.year})` : ""}`,
    month: b.month,
    day: b.day,
    year: b.year,
    next: `${describeDate(b.nextDate)}${b.daysUntil === 0 ? " (today)" : b.daysUntil === 1 ? " (tomorrow)" : ` (in ${b.daysUntil} days)`}`,
    ...(b.turns !== null ? { turns: b.turns } : {}),
    ...(b.notes ? { notes: b.notes } : {}),
    reminder: b.reminder ? `${b.reminder.daysBefore === 0 ? "on the day" : `${b.reminder.daysBefore} day(s) before`} at ${b.reminder.time}` : "none",
  });

  const ok = (data: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(data, null, 1) }] });
  const run = (fn: () => unknown) => async (): Promise<CallToolResult> => {
    try {
      return ok(fn());
    } catch (err) {
      if (err instanceof AppError) return { isError: true, content: [{ type: "text", text: `${err.code}: ${err.message}` }] };
      throw err;
    }
  };
  // Register a tool; write tools are left out entirely for read-only tokens.
  const tool = <S extends z.ZodRawShape>(
    name: string,
    cfg: { title: string; description: string; input: S; annotations: typeof read | typeof write | typeof destroy },
    fn: (args: z.infer<z.ZodObject<S>>) => unknown,
  ) => {
    if (!cfg.annotations.readOnlyHint && !canWrite) return;
    server.registerTool(
      name,
      { title: cfg.title, description: cfg.description, inputSchema: cfg.input, annotations: { title: cfg.title, ...cfg.annotations } },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ((args: any) => run(() => fn(args))()) as never,
    );
  };

  const range = (from: string, to: string, maxDays = MAX_RANGE_DAYS) => {
    const zone = tz();
    const f = parseBound(from, zone, "from");
    let t = parseBound(to, zone, "to");
    // A bare end date means "through that day".
    if (/^\d{4}-\d{2}-\d{2}$/.test(to)) t = parseBound(addDays(to, 1), zone, "to");
    if (t <= f) throw badRequest("to must be after from");
    if (t.getTime() - f.getTime() > maxDays * 86400_000) throw badRequest(`range is limited to ${maxDays} days`);
    return { from: f, to: t };
  };
  const listing = (from: Date, to: Date, calendarIds?: string[], q?: string) =>
    listAgenda(db, { from, to, calendarIds, q }).map((o) => (o.kind === "birthday" ? bocc(o) : o.kind === "holiday" ? hocc(o) : occ(o)));

  // ---------- fields ----------
  const dateOrTime = z.string().describe("A date (2026-12-17) or a date-time (2026-12-17T09:00, wall-clock in the calendar's timezone, or with an offset)");
  const scope = z
    .enum(["this", "following", "all"])
    .optional()
    .describe('For a repeating event: "this" occurrence only, "this and following", or "all". Defaults to "this" when an occurrence id is given, otherwise "all".');
  const eventFields = {
    calendarId: z.string().describe("Calendar id from list_calendars"),
    title: z.string().min(1).max(500),
    start: z.string().describe("2026-12-17T09:00 (wall-clock in timezone), an ISO time with offset, or 2026-12-17 for an all-day event"),
    end: z.string().optional().describe("Exclusive end, same form as start. Default: 1 hour after start, or the next day for all-day. For an all-day event on 17-18 Dec, end is 2026-12-19."),
    allDay: z.boolean().optional().describe("True for an all-day event (start/end are dates)"),
    timezone: z.string().optional().describe("IANA timezone for a timed event, e.g. America/New_York. Default: the calendar's timezone"),
    location: z.string().max(1000).optional(),
    notes: z.string().max(20000).optional(),
    rrule: z.string().nullable().optional().describe("RFC 5545 repeat rule, e.g. FREQ=WEEKLY;BYDAY=MO,WE or FREQ=MONTHLY;COUNT=6. null removes repetition"),
    reminders: z.array(z.number().int().min(0).max(40320)).optional().describe("Reminders, in minutes before start, e.g. [10, 1440]"),
  };
  const bdayFields = {
    name: z.string().min(1).max(200),
    month: z.number().int().min(1).max(12),
    day: z.number().int().min(1).max(31),
    year: z.number().int().nullable().optional().describe("Birth year, if known (used to show the age)"),
    notes: z.string().max(5000).optional(),
    reminder: z
      .object({ daysBefore: z.number().int().min(0).max(60), time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/) })
      .nullable()
      .optional()
      .describe("When to be reminded, e.g. {daysBefore: 1, time: \"09:00\"}; null for none. Default: on the day at 09:00"),
  };

  const BUILTIN_NOTES: Record<string, string> = {
    [BIRTHDAYS_CALENDAR_ID]: "Birthdays: change these with the birthday tools",
    [HOLIDAYS_CALENDAR_ID]: "US federal holidays (with observed days) and common observances, every year; built in and read-only",
  };

  // ---------- read tools ----------
  tool(
    "list_calendars",
    { title: "List calendars", description: "Calendars with their ids, plus today's date and the calendar's timezone.", input: {}, annotations: read },
    () => {
      const zone = tz();
      return {
        now: describeInstant(new Date().toISOString(), zone),
        today: todayIn(zone),
        timezone: zone,
        access: canWrite ? "read-write" : "read-only",
        calendars: listCalendars(db).map((c) => ({ id: c.id, name: c.name, visible: c.visible, ...(BUILTIN_NOTES[c.id] ? { note: BUILTIN_NOTES[c.id] } : {}) })),
      };
    },
  );

  tool(
    "list_events",
    {
      title: "List events",
      description: "Events (repeating ones expanded), birthdays and US holidays between two dates or times, in order. A bare end date includes that whole day.",
      input: {
        from: dateOrTime,
        to: dateOrTime,
        calendarIds: z.array(z.string()).optional().describe("Only these calendars (\"birthdays\" is the birthdays calendar, \"holidays\" the US holidays). Default: all"),
      },
      annotations: read,
    },
    (a) => {
      const { from, to } = range(a.from, a.to);
      return { timezone: tz(), items: listing(from, to, a.calendarIds) };
    },
  );

  tool(
    "search_events",
    {
      title: "Search events",
      description: "Find events, birthdays and US holidays whose title, location or notes contain the text. Default window: a year back to two years ahead.",
      input: {
        query: z.string().min(1),
        from: dateOrTime.optional(),
        to: dateOrTime.optional(),
        limit: z.number().int().min(1).max(200).optional().describe("Default 50"),
      },
      annotations: read,
    },
    (a) => {
      const today = todayIn(tz());
      const { from, to } = range(a.from ?? addDays(today, -365), a.to ?? addDays(today, 730), 1200);
      const items = listing(from, to, undefined, a.query);
      const limit = a.limit ?? 50;
      return { timezone: tz(), total: items.length, items: items.slice(0, limit) };
    },
  );

  tool(
    "get_event",
    {
      title: "Get event",
      description: "One event in full, by event id or occurrence id. For an occurrence id of a repeating event, also returns that occurrence.",
      input: { id: z.string() },
      annotations: read,
    },
    (a) => {
      const { eventId, occurrence } = splitOccurrenceId(a.id);
      const ev = detail(getEvent(db, eventId));
      return occurrence ? { event: ev, occurrence: occ(getOccurrence(db, eventId, occurrence)) } : ev;
    },
  );

  tool(
    "find_free_time",
    {
      title: "Find free time",
      description: "Free slots of at least the given length between two dates, within daily hours. Timed events count as busy; all-day events, birthdays and holidays do not. At most 92 days at a time.",
      input: {
        from: dateOrTime,
        to: dateOrTime,
        durationMinutes: z.number().int().min(1),
        dayStart: z.string().optional().describe("HH:MM, default 08:00"),
        dayEnd: z.string().optional().describe("HH:MM, default 20:00"),
        timezone: z.string().optional().describe("Default: the calendar's timezone"),
      },
      annotations: read,
    },
    (a) => {
      const { from, to } = range(a.from, a.to);
      const zone = a.timezone ?? tz();
      const slots = findFreeTime(db, { from, to, duration: a.durationMinutes, dayStart: a.dayStart, dayEnd: a.dayEnd, timezone: zone });
      return { timezone: zone, slots: slots.map((s) => ({ when: when({ allDay: false, start: s.start, end: s.end, timezone: zone }), start: s.startLocal, end: s.endLocal, minutes: s.minutes })) };
    },
  );

  tool(
    "list_birthdays",
    { title: "List birthdays", description: "Every birthday, soonest first, with the next date and age.", input: { query: z.string().optional().describe("Filter by name") }, annotations: read },
    (a) => ({ today: describeDate(todayIn(tz())), items: listBirthdays(db, a.query).map(bday) }),
  );

  // ---------- write tools ----------
  tool(
    "create_event",
    { title: "Create event", description: "Add an event. Returns it with its id.", input: eventFields, annotations: write },
    (a) => detail(change("create event", (c) => createEvent(c, db, a))),
  );

  tool(
    "update_event",
    {
      title: "Update event",
      description:
        "Change an event: send only the fields to change. For one occurrence of a repeating event pass its occurrence id (from list_events) and scope \"this\" or \"following\". Returns the series edited.",
      input: {
        id: z.string().describe("Event id or occurrence id"),
        scope,
        ...Object.fromEntries(Object.entries(eventFields).map(([k, v]) => [k, (v as z.ZodTypeAny).optional()])),
      } as { id: z.ZodString; scope: typeof scope } & { [K in keyof typeof eventFields]: z.ZodOptional<(typeof eventFields)[K]> },
      annotations: write,
    },
    (a) => {
      const { id, scope: s, ...patch } = a;
      const { eventId, occurrence } = splitOccurrenceId(id);
      return detail(change("update event", (c) => updateEvent(c, db, eventId, patch, { scope: s, occurrence })));
    },
  );

  tool(
    "delete_event",
    {
      title: "Delete event",
      description: "Delete an event (soft: restore_event brings it back within 30 days). For a repeating event, pass an occurrence id and scope to delete one occurrence or this and following.",
      input: { id: z.string().describe("Event id or occurrence id"), scope },
      annotations: destroy,
    },
    (a) => {
      const { eventId, occurrence } = splitOccurrenceId(a.id);
      const before = getEvent(db, eventId);
      change("delete event", (c) => deleteEvent(c, db, eventId, { scope: a.scope, occurrence }));
      return { ok: true, deleted: before.title, eventId, note: "Undo with restore_event within 30 days (whole-series deletes), or by editing the series." };
    },
  );

  tool(
    "restore_event",
    { title: "Restore event", description: "Bring back a deleted event by its event id.", input: { id: z.string() }, annotations: write },
    (a) => detail(change("restore event", (c) => restoreEvent(c, db, splitOccurrenceId(a.id).eventId))),
  );

  tool(
    "add_birthday",
    { title: "Add birthday", description: "Add someone's birthday. It shows in the Birthdays list and on the calendar every year.", input: bdayFields, annotations: write },
    (a) => bday(change("add birthday", (c) => createBirthday(c, db, a))),
  );

  tool(
    "update_birthday",
    {
      title: "Update birthday",
      description: "Change a birthday: send only the fields to change.",
      input: {
        id: z.string(),
        name: bdayFields.name.optional(),
        month: bdayFields.month.optional(),
        day: bdayFields.day.optional(),
        year: bdayFields.year,
        notes: bdayFields.notes,
        reminder: bdayFields.reminder,
      },
      annotations: write,
    },
    (a) => {
      const { id, ...patch } = a;
      return bday(change("update birthday", (c) => updateBirthday(c, db, id, patch)));
    },
  );

  tool(
    "delete_birthday",
    { title: "Delete birthday", description: "Delete a birthday (soft: restore_birthday brings it back within 30 days).", input: { id: z.string() }, annotations: destroy },
    (a) => {
      change("delete birthday", (c) => deleteBirthday(c, db, a.id));
      return { ok: true, birthdayId: a.id };
    },
  );

  tool(
    "restore_birthday",
    { title: "Restore birthday", description: "Bring back a deleted birthday.", input: { id: z.string() }, annotations: write },
    (a) => bday(change("restore birthday", (c) => restoreBirthday(c, db, a.id))),
  );

  return server;
}

/** Mounts POST /mcp. Auth is done by the app's onRequest hook (bearer token only for this route). */
export function mcpRoutes(app: FastifyInstance, db: DB) {
  const config = { bearerOnly: true } as const;
  app.post("/mcp", { config, schema: { hide: true } }, async (req, reply) => {
    const server = mcpServer(db, req.principal!);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.hijack();
    reply.raw.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  });
  // Stateless server: no server-initiated stream and no sessions to end.
  const notAllowed = async (_req: unknown, reply: { status: (n: number) => { header: (k: string, v: string) => { send: (b: unknown) => unknown } } }) =>
    reply.status(405).header("allow", "POST").send({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
  app.get("/mcp", { config, schema: { hide: true } }, notAllowed as never);
  app.delete("/mcp", { config, schema: { hide: true } }, notAllowed as never);
}
