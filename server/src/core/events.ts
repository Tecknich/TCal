import { randomUUID } from "node:crypto";
import type { DB } from "../db.js";
import { assertWritableCalendar } from "./calendars.js";
import { badRequest, notFound } from "./errors.js";
import {
  between,
  countBefore,
  floatingOfKey,
  getRrulePart,
  isOccurrence,
  keyOf,
  normalizeRrule,
  setRrulePart,
  untilBefore,
} from "./recurrence.js";
import { defaultZone } from "./settings.js";
import { type Change, getRow, nowIso, type Row } from "./store.js";
import {
  addDays,
  assertZone,
  daysBetween,
  fromFloating,
  localIso,
  parseDate,
  parseInstant,
  toFloating,
} from "./time.js";
import { DateTime } from "luxon";

export type Scope = "this" | "following" | "all";

export interface EventRow {
  id: string;
  ical_uid: string;
  calendar_id: string;
  title: string;
  location: string;
  notes: string;
  start: string;
  end: string;
  all_day: number;
  timezone: string;
  rrule: string | null;
  reminders: string;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  last_changed_by: string;
}

export interface OverrideRow {
  id: string;
  event_id: string;
  original_start: string;
  cancelled: number;
  title: string | null;
  location: string | null;
  notes: string | null;
  start: string | null;
  end: string | null;
  reminders: string | null;
}

/** One occurrence of an event as clients see it. */
export interface Occurrence {
  id: string;
  kind: "event";
  eventId: string;
  calendarId: string;
  title: string;
  location: string;
  notes: string;
  allDay: boolean;
  /** UTC instant for timed events, YYYY-MM-DD for all-day events. */
  start: string;
  /** Exclusive: UTC instant, or the day after the last day for all-day events. */
  end: string;
  startLocal: string | null;
  endLocal: string | null;
  timezone: string;
  recurring: boolean;
  rrule: string | null;
  /** Original start of this occurrence within its series; pass it back with scope "this"/"following". */
  occurrence: string | null;
  modified: boolean;
  reminders: number[];
}

export interface EventInput {
  calendarId?: string;
  title?: string;
  location?: string;
  notes?: string;
  allDay?: boolean;
  start?: string;
  end?: string;
  timezone?: string;
  rrule?: string | null;
  reminders?: number[];
}

const OCC_SEP = "::";

export function splitOccurrenceId(id: string): { eventId: string; occurrence: string | null } {
  const i = id.indexOf(OCC_SEP);
  return i < 0 ? { eventId: id, occurrence: null } : { eventId: id.slice(0, i), occurrence: id.slice(i + OCC_SEP.length) };
}

function checkReminders(r: number[] | undefined): number[] | undefined {
  if (r === undefined) return undefined;
  if (!Array.isArray(r) || r.some((m) => !Number.isInteger(m) || m < 0 || m > 40320)) {
    throw badRequest("reminders must be whole minutes before the start, between 0 and 40320");
  }
  return [...new Set(r)].sort((a, b) => a - b);
}

/** Normalises start/end for the event's kind. Returns [start, end]. */
function normaliseTimes(allDay: boolean, start: string, end: string | undefined, tz: string): [string, string] {
  if (allDay) {
    const s = parseDate(start.slice(0, 10), "start");
    const e = end === undefined ? addDays(s, 1) : parseDate(end.slice(0, 10), "end");
    if (e <= s) throw badRequest("end must be after start (all-day end is exclusive: the day after the last day)");
    return [s, e];
  }
  const s = parseInstant(start, tz, "start");
  const e = end === undefined ? new Date(new Date(s).getTime() + 3600_000).toISOString() : parseInstant(end, tz, "end");
  if (e <= s) throw badRequest("end must be after start");
  return [s, e];
}

function eventRow(db: DB, id: string, includeDeleted = false): EventRow {
  const r = getRow(db, "event", id) as EventRow | undefined;
  if (!r || (!includeDeleted && r.deleted_at)) throw notFound("event");
  return r;
}

function overridesOf(db: DB, eventIds: string[]): Map<string, Map<string, OverrideRow>> {
  const out = new Map<string, Map<string, OverrideRow>>();
  if (!eventIds.length) return out;
  const rows = db
    .prepare(`SELECT * FROM event_overrides WHERE event_id IN (${eventIds.map(() => "?").join(",")})`)
    .all(...eventIds) as OverrideRow[];
  for (const o of rows) {
    if (!out.has(o.event_id)) out.set(o.event_id, new Map());
    out.get(o.event_id)!.set(o.original_start, o);
  }
  return out;
}

function durationOf(ev: EventRow): number {
  return ev.all_day ? daysBetween(ev.start, ev.end) : new Date(ev.end).getTime() - new Date(ev.start).getTime();
}

/** Start/end of the occurrence whose original start is `key`, before overrides. */
function occurrenceTimes(ev: EventRow, key: string): [string, string] {
  if (ev.all_day) return [key, addDays(key, durationOf(ev))];
  return [key, new Date(new Date(key).getTime() + durationOf(ev)).toISOString()];
}

function makeOccurrence(ev: EventRow, key: string | null, ov: OverrideRow | undefined): Occurrence {
  const [s0, e0] = key ? occurrenceTimes(ev, key) : [ev.start, ev.end];
  const start = ov?.start ?? s0;
  const end = ov?.end ?? e0;
  return {
    id: key ? `${ev.id}${OCC_SEP}${key}` : ev.id,
    kind: "event",
    eventId: ev.id,
    calendarId: ev.calendar_id,
    title: ov?.title ?? ev.title,
    location: ov?.location ?? ev.location,
    notes: ov?.notes ?? ev.notes,
    allDay: !!ev.all_day,
    start,
    end,
    startLocal: ev.all_day ? null : localIso(start, ev.timezone),
    endLocal: ev.all_day ? null : localIso(end, ev.timezone),
    timezone: ev.timezone,
    recurring: !!ev.rrule,
    rrule: ev.rrule,
    occurrence: key,
    modified: !!ov && !ov.cancelled,
    reminders: JSON.parse(ov?.reminders ?? ev.reminders),
  };
}

/** Real time span of an occurrence, for range checks. All-day dates are read in tz. */
export function spanOf(o: { allDay: boolean; start: string; end: string }, tz: string): [number, number] {
  if (!o.allDay) return [new Date(o.start).getTime(), new Date(o.end).getTime()];
  return [
    DateTime.fromISO(o.start, { zone: tz }).toMillis(),
    DateTime.fromISO(o.end, { zone: tz }).toMillis(),
  ];
}

export interface RangeQuery {
  from: Date;
  to: Date;
  calendarIds?: string[];
  q?: string;
}

/** All event occurrences overlapping [from, to), recurring series expanded. */
export function listOccurrences(db: DB, query: RangeQuery): Occurrence[] {
  const tz = defaultZone(db);
  const fromMs = query.from.getTime();
  const toMs = query.to.getTime();
  const pad = 2 * 86400_000;
  const loIso = new Date(fromMs - pad).toISOString();
  const hiIso = new Date(toMs + pad).toISOString();
  const params: unknown[] = [hiIso, loIso.slice(0, 10)];
  let sql = `SELECT e.* FROM events e JOIN calendars c ON c.id = e.calendar_id
     WHERE e.deleted_at IS NULL AND c.deleted_at IS NULL
       AND (e.rrule IS NOT NULL OR (e.start < ? AND e.end >= ?))`;
  if (query.calendarIds?.length) {
    sql += ` AND e.calendar_id IN (${query.calendarIds.map(() => "?").join(",")})`;
    params.push(...query.calendarIds);
  }
  const events = db.prepare(sql).all(...params) as EventRow[];
  const recurring = events.filter((e) => e.rrule);
  const ovs = overridesOf(db, recurring.map((e) => e.id));
  const out: Occurrence[] = [];
  const overlaps = (o: Occurrence) => {
    const [s, e] = spanOf(o, o.allDay ? tz : o.timezone);
    return s < toMs && e > fromMs;
  };

  for (const ev of events) {
    if (!ev.rrule) {
      const o = makeOccurrence(ev, null, undefined);
      if (overlaps(o)) out.push(o);
      continue;
    }
    const zone = ev.all_day ? tz : ev.timezone;
    const dur = durationOf(ev) * (ev.all_day ? 86400_000 : 1);
    const lo = toFloating(new Date(fromMs - dur - pad).toISOString(), zone);
    const hi = toFloating(new Date(toMs + pad).toISOString(), zone);
    const evOvs = ovs.get(ev.id) ?? new Map<string, OverrideRow>();
    const seen = new Set<string>();
    for (const f of between(ev as EventRow & { rrule: string }, lo, hi)) {
      const key = keyOf(ev as EventRow & { rrule: string }, f);
      seen.add(key);
      const ov = evOvs.get(key);
      if (ov?.cancelled) continue;
      const o = makeOccurrence(ev, key, ov);
      if (overlaps(o)) out.push(o);
    }
    // Occurrences moved into the range from outside it.
    for (const [key, ov] of evOvs) {
      if (seen.has(key) || ov.cancelled || !ov.start) continue;
      const o = makeOccurrence(ev, key, ov);
      if (overlaps(o) && isOccurrence(ev as EventRow & { rrule: string }, key)) out.push(o);
    }
  }

  let result = out;
  if (query.q) {
    const needle = query.q.toLowerCase();
    result = out.filter((o) => `${o.title}\n${o.location}\n${o.notes}`.toLowerCase().includes(needle));
  }
  return result.sort((a, b) => spanOf(a, tz)[0] - spanOf(b, tz)[0] || a.title.localeCompare(b.title));
}

export interface EventDetail {
  id: string;
  icalUid: string;
  calendarId: string;
  title: string;
  location: string;
  notes: string;
  allDay: boolean;
  start: string;
  end: string;
  startLocal: string | null;
  endLocal: string | null;
  timezone: string;
  rrule: string | null;
  reminders: number[];
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  lastChangedBy: string;
  exceptions: { occurrence: string; cancelled: boolean; title?: string; start?: string; end?: string }[];
}

export function getEvent(db: DB, id: string, includeDeleted = false): EventDetail {
  const ev = eventRow(db, id, includeDeleted);
  const ovs = [...(overridesOf(db, [id]).get(id)?.values() ?? [])].sort((a, b) =>
    a.original_start.localeCompare(b.original_start),
  );
  return {
    id: ev.id,
    icalUid: ev.ical_uid,
    calendarId: ev.calendar_id,
    title: ev.title,
    location: ev.location,
    notes: ev.notes,
    allDay: !!ev.all_day,
    start: ev.start,
    end: ev.end,
    startLocal: ev.all_day ? null : localIso(ev.start, ev.timezone),
    endLocal: ev.all_day ? null : localIso(ev.end, ev.timezone),
    timezone: ev.timezone,
    rrule: ev.rrule,
    reminders: JSON.parse(ev.reminders),
    createdAt: ev.created_at,
    updatedAt: ev.updated_at,
    deletedAt: ev.deleted_at,
    lastChangedBy: ev.last_changed_by,
    exceptions: ovs.map((o) => ({
      occurrence: o.original_start,
      cancelled: !!o.cancelled,
      ...(o.title !== null ? { title: o.title } : {}),
      ...(o.start !== null ? { start: o.start } : {}),
      ...(o.end !== null ? { end: o.end } : {}),
    })),
  };
}

/** One occurrence of a series (or the event itself) by series id and key. */
export function getOccurrence(db: DB, eventId: string, key: string | null): Occurrence {
  const ev = eventRow(db, eventId);
  if (!key || !ev.rrule) return makeOccurrence(ev, ev.rrule ? ev.start : null, overridesOf(db, [eventId]).get(eventId)?.get(ev.start));
  if (!isOccurrence(ev as EventRow & { rrule: string }, key)) throw notFound("occurrence");
  const ov = overridesOf(db, [eventId]).get(eventId)?.get(key);
  if (ov?.cancelled) throw notFound("occurrence");
  return makeOccurrence(ev, key, ov);
}

export function createEvent(c: Change, db: DB, input: EventInput, icalUid?: string): EventDetail {
  if (!input.title?.trim()) throw badRequest("title is required");
  if (!input.calendarId) throw badRequest("calendarId is required");
  if (!input.start) throw badRequest("start is required");
  assertWritableCalendar(db, input.calendarId);
  const tz = assertZone(input.timezone ?? defaultZone(db));
  const allDay = !!input.allDay;
  const [start, end] = normaliseTimes(allDay, input.start, input.end, tz);
  const id = randomUUID();
  const t = nowIso();
  const row: EventRow = {
    id,
    ical_uid: icalUid ?? `${id}@tcal`,
    calendar_id: input.calendarId,
    title: input.title.trim(),
    location: input.location ?? "",
    notes: input.notes ?? "",
    start,
    end,
    all_day: allDay ? 1 : 0,
    timezone: tz,
    rrule: input.rrule ? normalizeRrule(input.rrule) : null,
    reminders: JSON.stringify(checkReminders(input.reminders) ?? []),
    created_at: t,
    updated_at: t,
    deleted_at: null,
    last_changed_by: c.client,
  };
  c.write("event", id, row as unknown as Row);
  return getEvent(db, id);
}

/** Applies a patch to a base event row; returns the new row (not written). */
function patchedRow(db: DB, ev: EventRow, p: EventInput, client: string): EventRow {
  if (p.title !== undefined && !p.title.trim()) throw badRequest("title must not be empty");
  if (p.calendarId !== undefined) assertWritableCalendar(db, p.calendarId);
  const tz = assertZone(p.timezone ?? ev.timezone);
  const allDay = p.allDay ?? !!ev.all_day;
  let start = ev.start;
  let end = ev.end;
  if (p.start !== undefined || p.end !== undefined || allDay !== !!ev.all_day) {
    if (p.start === undefined && allDay !== !!ev.all_day) {
      throw badRequest("start is required when switching between all-day and timed");
    }
    const s = p.start ?? start;
    // Keep the duration when only the start moves.
    let e = p.end;
    if (e === undefined && allDay === !!ev.all_day) {
      if (allDay) e = addDays(parseDate(s.slice(0, 10), "start"), durationOf(ev));
      else e = new Date(new Date(parseInstant(s, tz, "start")).getTime() + durationOf(ev)).toISOString();
    }
    [start, end] = normaliseTimes(allDay, s, e, tz);
  }
  return {
    ...ev,
    calendar_id: p.calendarId ?? ev.calendar_id,
    title: p.title?.trim() ?? ev.title,
    location: p.location ?? ev.location,
    notes: p.notes ?? ev.notes,
    start,
    end,
    all_day: allDay ? 1 : 0,
    timezone: tz,
    rrule: p.rrule === undefined ? ev.rrule : p.rrule ? normalizeRrule(p.rrule) : null,
    reminders: p.reminders === undefined ? ev.reminders : JSON.stringify(checkReminders(p.reminders)),
    updated_at: nowIso(),
    last_changed_by: client,
  };
}

/**
 * Moves a series' overrides to follow a change of the series start, keeping
 * each override on the same occurrence. Overrides are dropped when the
 * pattern itself (rule, timezone, all-day) changed, since keys no longer map.
 */
function carryOverrides(c: Change, db: DB, before: EventRow, after: EventRow, ovs: OverrideRow[], targetId: string) {
  const patternChanged =
    before.rrule !== after.rrule && after.rrule !== null && !sameExceptEnd(before.rrule, after.rrule);
  for (const o of ovs) {
    if (!after.rrule || patternChanged || before.timezone !== after.timezone || before.all_day !== after.all_day) {
      c.write("override", o.id, null);
      continue;
    }
    let key = o.original_start;
    if (before.start !== after.start) {
      if (after.all_day) key = addDays(key, daysBetween(before.start, after.start));
      else {
        const shift = toFloating(after.start, after.timezone).getTime() - toFloating(before.start, before.timezone).getTime();
        key = fromFloating(new Date(toFloating(key, before.timezone).getTime() + shift), after.timezone);
      }
    }
    if (key === o.original_start && targetId === o.event_id) continue;
    c.write("override", o.id, { ...o, event_id: targetId, original_start: key } as unknown as Row);
  }
}

/** True when two rules differ only in COUNT/UNTIL. */
function sameExceptEnd(a: string | null, b: string | null): boolean {
  const strip = (r: string | null) =>
    (r ?? "").split(";").filter((p) => !/^(COUNT|UNTIL)=/i.test(p)).sort().join(";");
  return strip(a) === strip(b);
}

export interface Target {
  scope?: Scope;
  occurrence?: string | null;
}

function resolveTarget(ev: EventRow, t: Target): { scope: Scope; key: string | null } {
  const scope = t.scope ?? (t.occurrence ? "this" : "all");
  if (!ev.rrule) return { scope: "all", key: null };
  if (scope === "all") return { scope, key: null };
  if (!t.occurrence) throw badRequest(`scope "${scope}" needs the occurrence (its original start)`);
  const key = ev.all_day ? parseDate(t.occurrence.slice(0, 10), "occurrence") : new Date(t.occurrence).toISOString();
  if (!isOccurrence(ev as EventRow & { rrule: string }, key)) throw notFound("occurrence");
  // Editing "this and following" from the first occurrence is editing the whole series.
  if (scope === "following" && key === ev.start) return { scope: "all", key: null };
  return { scope, key };
}

export function updateEvent(c: Change, db: DB, id: string, patch: EventInput, target: Target = {}): EventDetail {
  const ev = eventRow(db, id);
  const { scope, key } = resolveTarget(ev, target);
  const ovs = [...(overridesOf(db, [id]).get(id)?.values() ?? [])];

  if (scope === "all") {
    const next = patchedRow(db, ev, patch, c.client);
    c.write("event", id, next as unknown as Row);
    carryOverrides(c, db, ev, next, ovs, id);
    return getEvent(db, id);
  }

  if (scope === "this") {
    if (patch.calendarId !== undefined || patch.rrule !== undefined || patch.allDay !== undefined || patch.timezone !== undefined) {
      throw badRequest('calendar, repeat rule, all-day and timezone can only be changed with scope "all" or "following"');
    }
    const existing = ovs.find((o) => o.original_start === key);
    const [s0, e0] = occurrenceTimes(ev, key!);
    const curStart = existing?.start ?? s0;
    const curEnd = existing?.end ?? e0;
    let start = curStart;
    let end = curEnd;
    if (patch.start !== undefined || patch.end !== undefined) {
      const s = patch.start ?? curStart;
      let e = patch.end;
      if (e === undefined) {
        if (ev.all_day) e = addDays(parseDate(s.slice(0, 10), "start"), daysBetween(curStart, curEnd));
        else e = new Date(new Date(parseInstant(s, ev.timezone, "start")).getTime() + (new Date(curEnd).getTime() - new Date(curStart).getTime())).toISOString();
      }
      [start, end] = normaliseTimes(!!ev.all_day, s, e, ev.timezone);
    }
    if (patch.title !== undefined && !patch.title.trim()) throw badRequest("title must not be empty");
    const row: OverrideRow = {
      id: existing?.id ?? randomUUID(),
      event_id: id,
      original_start: key!,
      cancelled: 0,
      title: patch.title?.trim() ?? existing?.title ?? null,
      location: patch.location ?? existing?.location ?? null,
      notes: patch.notes ?? existing?.notes ?? null,
      start: start === s0 ? null : start,
      end: end === e0 ? null : end,
      reminders: patch.reminders !== undefined ? JSON.stringify(checkReminders(patch.reminders)) : (existing?.reminders ?? null),
    };
    c.write("override", row.id, row as unknown as Row);
    c.write("event", id, { ...ev, updated_at: nowIso(), last_changed_by: c.client } as unknown as Row);
    return getEvent(db, id);
  }

  // scope === "following": end the old series before `key`, start a new one there.
  const newId = randomUUID();
  const [s0, e0] = occurrenceTimes(ev, key!);
  const base: EventRow = { ...ev, id: newId, ical_uid: `${newId}@tcal`, start: s0, end: e0, created_at: nowIso() };
  const oldCount = getRrulePart(ev.rrule!, "COUNT");
  if (oldCount) {
    const before = countBefore(ev as EventRow & { rrule: string }, key!);
    base.rrule = setRrulePart(ev.rrule!, "COUNT", String(Number(oldCount) - before));
  }
  const next = patchedRow(db, base, patch, c.client);
  const oldRule = setRrulePart(setRrulePart(ev.rrule!, "COUNT", null), "UNTIL", untilBefore(ev as EventRow & { rrule: string }, key!));
  c.write("event", id, { ...ev, rrule: oldRule, updated_at: nowIso(), last_changed_by: c.client } as unknown as Row);
  c.write("event", newId, next as unknown as Row);
  const later = ovs.filter((o) => (ev.all_day ? o.original_start >= key! : new Date(o.original_start) >= new Date(key!)));
  carryOverrides(c, db, base, next, later, newId);
  return getEvent(db, newId);
}

export function deleteEvent(c: Change, db: DB, id: string, target: Target = {}) {
  const ev = eventRow(db, id);
  const { scope, key } = resolveTarget(ev, target);
  const t = nowIso();
  if (scope === "all") {
    c.write("event", id, { ...ev, deleted_at: t, updated_at: t, last_changed_by: c.client } as unknown as Row);
    return;
  }
  if (scope === "this") {
    const existing = db.prepare("SELECT * FROM event_overrides WHERE event_id = ? AND original_start = ?").get(id, key) as OverrideRow | undefined;
    const row: OverrideRow = existing
      ? { ...existing, cancelled: 1 }
      : { id: randomUUID(), event_id: id, original_start: key!, cancelled: 1, title: null, location: null, notes: null, start: null, end: null, reminders: null };
    c.write("override", row.id, row as unknown as Row);
    c.write("event", id, { ...ev, updated_at: t, last_changed_by: c.client } as unknown as Row);
    return;
  }
  const rule = setRrulePart(setRrulePart(ev.rrule!, "COUNT", null), "UNTIL", untilBefore(ev as EventRow & { rrule: string }, key!));
  c.write("event", id, { ...ev, rrule: rule, updated_at: t, last_changed_by: c.client } as unknown as Row);
  for (const o of overridesOf(db, [id]).get(id)?.values() ?? []) {
    const after = ev.all_day ? o.original_start >= key! : new Date(o.original_start) >= new Date(key!);
    if (after) c.write("override", o.id, null);
  }
}

export function restoreEvent(c: Change, db: DB, id: string): EventDetail {
  const ev = eventRow(db, id, true);
  if (!ev.deleted_at) return getEvent(db, id);
  c.write("event", id, { ...ev, deleted_at: null, updated_at: nowIso(), last_changed_by: c.client } as unknown as Row);
  return getEvent(db, id);
}

/** Raw rows for export/import. */
export function allLiveEvents(db: DB, calendarIds?: string[]): { ev: EventRow; overrides: OverrideRow[] }[] {
  let sql = `SELECT e.* FROM events e JOIN calendars c ON c.id = e.calendar_id WHERE e.deleted_at IS NULL AND c.deleted_at IS NULL`;
  const params: string[] = [];
  if (calendarIds?.length) {
    sql += ` AND e.calendar_id IN (${calendarIds.map(() => "?").join(",")})`;
    params.push(...calendarIds);
  }
  const evs = db.prepare(sql).all(...params) as EventRow[];
  const ovs = overridesOf(db, evs.map((e) => e.id));
  return evs.map((ev) => ({ ev, overrides: [...(ovs.get(ev.id)?.values() ?? [])] }));
}

export { floatingOfKey };
