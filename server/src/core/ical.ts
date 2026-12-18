import { randomUUID } from "node:crypto";
import ICAL from "ical.js";
import { DateTime, IANAZone } from "luxon";
import type { DB } from "../db.js";
import { listBirthdays } from "./birthdays.js";
import { holidaysInYear } from "./holidays.js";
import { assertWritableCalendar } from "./calendars.js";
import { badRequest } from "./errors.js";
import {
  allLiveEvents,
  createEvent,
  type EventInput,
  type EventRow,
  type OverrideRow,
  updateEvent,
} from "./events.js";
import { isOccurrence, normalizeRrule } from "./recurrence.js";
import { defaultZone } from "./settings.js";
import { type Change, getRow, type Row } from "./store.js";
import { addDays } from "./time.js";

// ---------- export ----------

function esc(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
}

/** Folds a content line at 75 octets (RFC 5545 3.1). */
function fold(line: string): string {
  const bytes = Buffer.from(line, "utf8");
  if (bytes.length <= 75) return line;
  const parts: string[] = [];
  let cur = "";
  let len = 0;
  for (const ch of line) {
    const n = Buffer.byteLength(ch, "utf8");
    if (len + n > (parts.length ? 74 : 75)) {
      parts.push(cur);
      cur = "";
      len = 0;
    }
    cur += ch;
    len += n;
  }
  parts.push(cur);
  return parts.join("\r\n ");
}

const icsDate = (d: string) => d.replaceAll("-", "");
const icsUtc = (iso: string) => new Date(iso).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
const icsLocal = (iso: string, tz: string) => DateTime.fromISO(iso, { zone: "utc" }).setZone(tz).toFormat("yyyyLLdd'T'HHmmss");

function timeProp(name: string, value: string, ev: EventRow): string {
  return ev.all_day ? `${name};VALUE=DATE:${icsDate(value)}` : `${name};TZID=${ev.timezone}:${icsLocal(value, ev.timezone)}`;
}

function alarms(reminders: number[]): string[] {
  return reminders.flatMap((m) => ["BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:Reminder", `TRIGGER:-PT${m}M`, "END:VALARM"]);
}

/**
 * Calendar (or all calendars) as an iCalendar file, birthdays included.
 * US holidays only when asked for, as dated entries from last year to five years ahead.
 */
export function exportIcs(db: DB, opts: { calendarIds?: string[]; birthdays?: boolean; holidays?: boolean } = {}): string {
  const stamp = icsUtc(new Date().toISOString());
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//TCal//Personal calendar//EN", "CALSCALE:GREGORIAN"];
  for (const { ev, overrides } of allLiveEvents(db, opts.calendarIds)) {
    const common = (title: string, location: string, notes: string) => [
      `SUMMARY:${esc(title)}`,
      ...(location ? [`LOCATION:${esc(location)}`] : []),
      ...(notes ? [`DESCRIPTION:${esc(notes)}`] : []),
    ];
    lines.push(
      "BEGIN:VEVENT",
      `UID:${ev.ical_uid}`,
      `DTSTAMP:${stamp}`,
      timeProp("DTSTART", ev.start, ev),
      timeProp("DTEND", ev.end, ev),
      ...common(ev.title, ev.location, ev.notes),
      ...(ev.rrule ? [`RRULE:${ev.rrule}`] : []),
      ...overrides.filter((o) => o.cancelled).map((o) => timeProp("EXDATE", o.original_start, ev)),
      ...alarms(JSON.parse(ev.reminders)),
      "END:VEVENT",
    );
    for (const o of overrides.filter((x) => !x.cancelled)) {
      const dur = ev.all_day
        ? null
        : new Date(ev.end).getTime() - new Date(ev.start).getTime();
      const start = o.start ?? o.original_start;
      const end =
        o.end ?? (ev.all_day ? addDays(start, (Date.parse(ev.end) - Date.parse(ev.start)) / 86400_000) : new Date(Date.parse(start) + dur!).toISOString());
      lines.push(
        "BEGIN:VEVENT",
        `UID:${ev.ical_uid}`,
        `DTSTAMP:${stamp}`,
        timeProp("RECURRENCE-ID", o.original_start, ev),
        timeProp("DTSTART", start, ev),
        timeProp("DTEND", end, ev),
        ...common(o.title ?? ev.title, o.location ?? ev.location, o.notes ?? ev.notes),
        ...alarms(JSON.parse(o.reminders ?? ev.reminders)),
        "END:VEVENT",
      );
    }
  }
  if (opts.birthdays !== false) {
    for (const b of listBirthdays(db)) {
      const year = b.year ?? 2000; // any leap year works as the anchor for an unknown year
      const first = `${year}-${String(b.month).padStart(2, "0")}-${String(b.day).padStart(2, "0")}`;
      lines.push(
        "BEGIN:VEVENT",
        `UID:birthday-${b.id}@tcal`,
        `DTSTAMP:${stamp}`,
        `DTSTART;VALUE=DATE:${icsDate(first)}`,
        `DTEND;VALUE=DATE:${icsDate(addDays(first, 1))}`,
        `SUMMARY:${esc(`${b.name}'s birthday`)}`,
        b.month === 2 && b.day === 29 ? "RRULE:FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=-1" : "RRULE:FREQ=YEARLY",
        "CATEGORIES:BIRTHDAY",
        "TRANSP:TRANSPARENT",
        "END:VEVENT",
      );
    }
  }
  if (opts.holidays) {
    const y = new Date().getUTCFullYear();
    for (let year = y - 1; year <= y + 5; year++) {
      for (const h of holidaysInYear(year)) {
        lines.push(
          "BEGIN:VEVENT",
          `UID:${h.id.replace(/:/g, "-")}@tcal`,
          `DTSTAMP:${stamp}`,
          `DTSTART;VALUE=DATE:${icsDate(h.start)}`,
          `DTEND;VALUE=DATE:${icsDate(h.end)}`,
          `SUMMARY:${esc(h.title)}`,
          "CATEGORIES:HOLIDAY",
          "TRANSP:TRANSPARENT",
          "END:VEVENT",
        );
      }
    }
  }
  lines.push("END:VCALENDAR");
  return lines.map(fold).join("\r\n") + "\r\n";
}

// ---------- import ----------

export interface ImportResult {
  added: number;
  updated: number;
  skipped: number;
  dropped: Record<string, number>;
}

type ICALTime = InstanceType<typeof ICAL.Time>;
type ICALComponent = InstanceType<typeof ICAL.Component>;

interface Moment {
  allDay: boolean;
  /** YYYY-MM-DD for dates, UTC ISO for times. */
  value: string;
  tz: string;
}

function moment(comp: ICALComponent, prop: string, fallbackTz: string): Moment | null {
  const p = comp.getFirstProperty(prop);
  if (!p) return null;
  const t = p.getFirstValue() as ICALTime;
  return timeToMoment(t, (p.getParameter("tzid") as string | undefined) ?? null, fallbackTz);
}

function timeToMoment(t: ICALTime, tzid: string | null, fallbackTz: string): Moment {
  if (t.isDate) {
    return { allDay: true, value: `${t.year}-${String(t.month).padStart(2, "0")}-${String(t.day).padStart(2, "0")}`, tz: fallbackTz };
  }
  const wall = { year: t.year, month: t.month, day: t.day, hour: t.hour, minute: t.minute, second: t.second };
  if (t.zone?.tzid === "UTC" || (t as unknown as { timezone?: string }).timezone === "Z") {
    return { allDay: false, value: DateTime.fromObject(wall, { zone: "utc" }).toISO()!, tz: tzid && IANAZone.isValidZone(tzid) ? tzid : fallbackTz };
  }
  const zone = tzid && IANAZone.isValidZone(tzid) ? tzid : fallbackTz;
  return { allDay: false, value: DateTime.fromObject(wall, { zone }).toUTC().toISO()!, tz: zone };
}

function text(comp: ICALComponent, prop: string): string {
  const v = comp.getFirstPropertyValue(prop);
  return v == null ? "" : String(v);
}

function reminders(comp: ICALComponent, dropped: Record<string, number>): number[] {
  const out: number[] = [];
  for (const a of comp.getAllSubcomponents("valarm")) {
    const trig = a.getFirstPropertyValue("trigger") as unknown;
    if (trig && typeof (trig as { toSeconds?: () => number }).toSeconds === "function") {
      const secs = (trig as { toSeconds: () => number }).toSeconds();
      const rel = a.getFirstProperty("trigger")?.getParameter("related");
      if (secs <= 0 && rel !== "END") {
        out.push(Math.min(40320, Math.round(-secs / 60)));
        continue;
      }
    }
    bump(dropped, "unsupported reminders");
  }
  return [...new Set(out)];
}

function bump(d: Record<string, number>, k: string, n = 1) {
  d[k] = (d[k] ?? 0) + n;
}

/**
 * Imports an .ics file into one calendar. Events keep their UID, so importing
 * the same file again updates them instead of adding duplicates.
 */
export function importIcs(c: Change, db: DB, calendarId: string, ics: string): ImportResult {
  assertWritableCalendar(db, calendarId);
  let root: ICALComponent;
  try {
    root = new ICAL.Component(ICAL.parse(ics));
  } catch (e) {
    throw badRequest(`not a valid iCalendar file: ${(e as Error).message}`);
  }
  const tz = defaultZone(db);
  const result: ImportResult = { added: 0, updated: 0, skipped: 0, dropped: {} };
  const byUid = new Map<string, { master?: ICALComponent; exceptions: ICALComponent[] }>();
  for (const v of root.getAllSubcomponents("vevent")) {
    const uid = text(v, "uid") || `import-${randomUUID()}`;
    if (!byUid.has(uid)) byUid.set(uid, { exceptions: [] });
    const g = byUid.get(uid)!;
    if (v.getFirstProperty("recurrence-id")) g.exceptions.push(v);
    else g.master = v;
  }

  for (const [uid, g] of byUid) {
    const m = g.master;
    if (!m) {
      result.skipped += g.exceptions.length;
      bump(result.dropped, "changed occurrences without their series");
      continue;
    }
    const start = moment(m, "dtstart", tz);
    if (!start) {
      result.skipped++;
      bump(result.dropped, "events without a start");
      continue;
    }
    let end = moment(m, "dtend", tz);
    if (!end) {
      const dur = m.getFirstPropertyValue("duration") as { toSeconds(): number } | null;
      if (dur) {
        end = start.allDay
          ? { ...start, value: addDays(start.value, Math.max(1, Math.round(dur.toSeconds() / 86400))) }
          : { ...start, value: new Date(Date.parse(start.value) + dur.toSeconds() * 1000).toISOString() };
      } else {
        end = start.allDay ? { ...start, value: addDays(start.value, 1) } : start;
      }
    }
    if (!start.allDay && end.value <= start.value) end = { ...start, value: new Date(Date.parse(start.value) + 3600_000).toISOString() };
    if (start.allDay && end.value <= start.value) end = { ...start, value: addDays(start.value, 1) };

    const att = m.getAllProperties("attendee").length + g.exceptions.reduce((n, e) => n + e.getAllProperties("attendee").length, 0);
    if (att) bump(result.dropped, "attendees", att);
    const attach = m.getAllProperties("attach").length;
    if (attach) bump(result.dropped, "attachments", attach);
    if (m.getAllProperties("rdate").length) bump(result.dropped, "extra dates (RDATE)", m.getAllProperties("rdate").length);

    let rrule: string | null = null;
    const rr = m.getFirstPropertyValue("rrule");
    if (rr) {
      try {
        rrule = normalizeRrule(String(rr));
      } catch {
        bump(result.dropped, "unsupported repeat rules (imported as single events)");
      }
    }

    const input: EventInput = {
      calendarId,
      title: text(m, "summary").trim() || "(no title)",
      location: text(m, "location"),
      notes: text(m, "description"),
      allDay: start.allDay,
      start: start.value,
      end: end.value,
      timezone: start.tz,
      rrule,
      reminders: reminders(m, result.dropped),
    };

    const existing = db
      .prepare("SELECT id FROM events WHERE ical_uid = ? AND calendar_id = ? AND deleted_at IS NULL")
      .get(uid, calendarId) as { id: string } | undefined;
    let eventId: string;
    if (existing) {
      updateEvent(c, db, existing.id, input, { scope: "all" });
      for (const o of db.prepare("SELECT id FROM event_overrides WHERE event_id = ?").all(existing.id) as { id: string }[]) {
        c.write("override", o.id, null);
      }
      eventId = existing.id;
      result.updated++;
    } else {
      eventId = createEvent(c, db, input, uid).id;
      result.added++;
    }

    const ev = getRow(db, "event", eventId) as unknown as EventRow;
    if (!ev.rrule) {
      if (g.exceptions.length) bump(result.dropped, "changed occurrences of non-repeating events", g.exceptions.length);
      continue;
    }
    const rec = ev as EventRow & { rrule: string };
    const writeOverride = (o: OverrideRow) => {
      const prior = db.prepare("SELECT id FROM event_overrides WHERE event_id = ? AND original_start = ?").get(eventId, o.original_start) as { id: string } | undefined;
      c.write("override", prior?.id ?? o.id, { ...o, id: prior?.id ?? o.id } as unknown as Row);
    };
    for (const p of m.getAllProperties("exdate")) {
      for (const t of p.getValues() as ICALTime[]) {
        const k = timeToMoment(t, (p.getParameter("tzid") as string | undefined) ?? start.tz, start.tz);
        const key = ev.all_day ? k.value.slice(0, 10) : k.value;
        if (!isOccurrence(rec, key)) continue;
        writeOverride({ id: randomUUID(), event_id: eventId, original_start: key, cancelled: 1, title: null, location: null, notes: null, start: null, end: null, reminders: null });
      }
    }
    for (const x of g.exceptions) {
      const rid = moment(x, "recurrence-id", start.tz)!;
      const key = ev.all_day ? rid.value.slice(0, 10) : rid.value;
      if (!isOccurrence(rec, key)) {
        bump(result.dropped, "changed occurrences that do not match the repeat rule");
        continue;
      }
      const xs = moment(x, "dtstart", start.tz);
      const xe = moment(x, "dtend", start.tz);
      writeOverride({
        id: randomUUID(),
        event_id: eventId,
        original_start: key,
        cancelled: text(x, "status").toUpperCase() === "CANCELLED" ? 1 : 0,
        title: text(x, "summary") || null,
        location: text(x, "location") || null,
        notes: text(x, "description") || null,
        start: xs && xs.allDay === !!ev.all_day && xs.value !== key ? xs.value : null,
        end: xe && xe.allDay === !!ev.all_day ? xe.value : null,
        reminders: x.getAllSubcomponents("valarm").length ? JSON.stringify(reminders(x, result.dropped)) : null,
      });
    }
  }
  return result;
}
