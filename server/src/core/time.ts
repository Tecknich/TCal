import { DateTime, IANAZone } from "luxon";
import { badRequest } from "./errors.js";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HAS_OFFSET_RE = /(Z|[+-]\d{2}:?\d{2})$/i;

export function assertZone(tz: string): string {
  if (!IANAZone.isValidZone(tz)) throw badRequest(`unknown timezone: ${tz}`);
  return tz;
}

/** A date-only value, YYYY-MM-DD. */
export function parseDate(input: string, field = "date"): string {
  if (!DATE_RE.test(input) || !DateTime.fromISO(input, { zone: "utc" }).isValid) {
    throw badRequest(`${field} must be a date like 2026-12-17`);
  }
  return input;
}

/**
 * A point in time. With an offset or Z it is taken as is; without one it is
 * wall-clock time in `tz`. Returns a UTC ISO string.
 */
export function parseInstant(input: string, tz: string, field = "time"): string {
  const dt = HAS_OFFSET_RE.test(input)
    ? DateTime.fromISO(input, { setZone: true })
    : DateTime.fromISO(input, { zone: tz });
  if (!dt.isValid || !/T/.test(input)) {
    throw badRequest(`${field} must be a date-time like 2026-12-17T09:00 or 2026-12-17T09:00:00Z`);
  }
  return dt.toUTC().toISO()!;
}

/** Any date or date-time, as a range bound. Dates are midnight in tz. */
export function parseBound(input: string, tz: string, field: string): Date {
  if (DATE_RE.test(input)) return DateTime.fromISO(parseDate(input, field), { zone: tz }).toJSDate();
  return new Date(parseInstant(input, tz, field));
}

/**
 * "Floating" representation used for recurrence: the wall-clock time in tz,
 * stored in a Date as if it were UTC. Rules expanded in this space follow
 * local time across daylight-saving changes.
 */
export function toFloating(utcIso: string, tz: string): Date {
  const l = DateTime.fromISO(utcIso, { zone: "utc" }).setZone(tz);
  return new Date(Date.UTC(l.year, l.month - 1, l.day, l.hour, l.minute, l.second, l.millisecond));
}

export function fromFloating(d: Date, tz: string): string {
  return DateTime.fromObject(
    {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      hour: d.getUTCHours(),
      minute: d.getUTCMinutes(),
      second: d.getUTCSeconds(),
      millisecond: d.getUTCMilliseconds(),
    },
    { zone: tz },
  )
    .toUTC()
    .toISO()!;
}

export function dateToFloating(date: string): Date {
  return new Date(`${date}T00:00:00.000Z`);
}

export function floatingToDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function addDays(date: string, n: number): string {
  return DateTime.fromISO(date, { zone: "utc" }).plus({ days: n }).toISODate()!;
}

export function daysBetween(a: string, b: string): number {
  return Math.round(
    DateTime.fromISO(b, { zone: "utc" }).diff(DateTime.fromISO(a, { zone: "utc" }), "days").days,
  );
}

export function localIso(utcIso: string, tz: string): string {
  return DateTime.fromISO(utcIso, { zone: "utc" }).setZone(tz).toISO({ suppressMilliseconds: true })!;
}

/** Human-readable, unambiguous: "Thu 2026-12-17 09:00 (Europe/London)". */
export function describeInstant(utcIso: string, tz: string): string {
  return DateTime.fromISO(utcIso, { zone: "utc" }).setZone(tz).toFormat("ccc yyyy-LL-dd HH:mm") + ` (${tz})`;
}

export function describeDate(date: string): string {
  return DateTime.fromISO(date, { zone: "utc" }).toFormat("ccc yyyy-LL-dd");
}

export function todayIn(tz: string): string {
  return DateTime.now().setZone(tz).toISODate()!;
}
