import { DateTime } from "luxon";

// ---------- repeat rules ----------

export type Freq = "none" | "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY" | "custom";
export const WEEKDAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"] as const;
export const WEEKDAY_LABEL: Record<string, string> = { MO: "Mon", TU: "Tue", WE: "Wed", TH: "Thu", FR: "Fri", SA: "Sat", SU: "Sun" };

export interface Repeat {
  freq: Freq;
  interval: number;
  byday: string[];
  end: "never" | "until" | "count";
  /** Last day, YYYY-MM-DD, in the calendar's timezone. */
  until: string;
  count: number;
  /** The whole rule, when it has parts the simple form can't show. */
  raw: string;
}

export const noRepeat = (): Repeat => ({ freq: "none", interval: 1, byday: [], end: "never", until: "", count: 10, raw: "" });

const SIMPLE_PARTS = new Set(["FREQ", "INTERVAL", "BYDAY", "UNTIL", "COUNT", "WKST"]);

/** Reads a stored RRULE into the form. Rules the form can't express become "custom". */
export function parseRrule(rule: string | null, allDay: boolean, zone: string): Repeat {
  const r = noRepeat();
  if (!rule) return r;
  r.raw = rule;
  const parts = new Map(
    rule
      .replace(/^RRULE:/i, "")
      .split(";")
      .filter(Boolean)
      .map((p) => {
        const [k, v = ""] = p.split("=");
        return [k.toUpperCase(), v.toUpperCase()] as const;
      }),
  );
  const freq = parts.get("FREQ");
  const byday = parts.get("BYDAY")?.split(",") ?? [];
  const simple =
    [...parts.keys()].every((k) => SIMPLE_PARTS.has(k)) &&
    (freq === "DAILY" || freq === "WEEKLY" || freq === "MONTHLY" || freq === "YEARLY") &&
    (byday.length === 0 || (freq === "WEEKLY" && byday.every((d) => (WEEKDAYS as readonly string[]).includes(d))));
  if (!simple) {
    r.freq = "custom";
    return r;
  }
  r.freq = freq as Freq;
  r.interval = Number(parts.get("INTERVAL") ?? 1) || 1;
  r.byday = byday;
  const until = parts.get("UNTIL");
  const count = parts.get("COUNT");
  if (count) {
    r.end = "count";
    r.count = Number(count) || 1;
  } else if (until) {
    r.end = "until";
    r.until = untilToDate(until, allDay, zone);
  }
  return r;
}

function untilToDate(until: string, allDay: boolean, zone: string): string {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(until);
  if (!m) return "";
  const date = `${m[1]}-${m[2]}-${m[3]}`;
  if (allDay || !m[4]) return date;
  const iso = `${date}T${m[4]}:${m[5]}:${m[6]}`;
  const dt = m[7] ? DateTime.fromISO(iso, { zone: "utc" }).setZone(zone) : DateTime.fromISO(iso, { zone });
  return dt.toISODate() ?? date;
}

/** Builds the RRULE for the form; null for "does not repeat". */
export function buildRrule(r: Repeat, allDay: boolean, zone: string): string | null {
  if (r.freq === "none") return null;
  if (r.freq === "custom") return r.raw.trim().replace(/^RRULE:/i, "") || null;
  const parts = [`FREQ=${r.freq}`];
  if (r.interval > 1) parts.push(`INTERVAL=${Math.floor(r.interval)}`);
  if (r.freq === "WEEKLY" && r.byday.length) parts.push(`BYDAY=${WEEKDAYS.filter((d) => r.byday.includes(d)).join(",")}`);
  if (r.end === "count") parts.push(`COUNT=${Math.max(1, Math.floor(r.count))}`);
  if (r.end === "until" && r.until) {
    if (allDay) parts.push(`UNTIL=${r.until.replaceAll("-", "")}`);
    else {
      // The whole last day counts, in the calendar's timezone.
      const end = DateTime.fromISO(r.until, { zone }).endOf("day").set({ millisecond: 0 }).toUTC();
      parts.push(`UNTIL=${end.toFormat("yyyyMMdd'T'HHmmss'Z'")}`);
    }
  }
  return parts.join(";");
}

/** Short English description, e.g. "Every 2 weeks on Mon, Wed, until 3 Mar 2027". */
export function describeRrule(rule: string | null, allDay: boolean, zone: string): string {
  if (!rule) return "Does not repeat";
  const r = parseRrule(rule, allDay, zone);
  if (r.freq === "custom") return `Repeats (${rule})`;
  const unit = { DAILY: "day", WEEKLY: "week", MONTHLY: "month", YEARLY: "year" }[r.freq as "DAILY"];
  let s = r.interval > 1 ? `Every ${r.interval} ${unit}s` : { DAILY: "Daily", WEEKLY: "Weekly", MONTHLY: "Monthly", YEARLY: "Yearly" }[r.freq as "DAILY"];
  if (r.freq === "WEEKLY" && r.byday.length) s += ` on ${WEEKDAYS.filter((d) => r.byday.includes(d)).map((d) => WEEKDAY_LABEL[d]).join(", ")}`;
  if (r.end === "count") s += `, ${r.count} time${r.count === 1 ? "" : "s"}`;
  if (r.end === "until" && r.until) s += `, until ${DateTime.fromISO(r.until).toFormat("d LLL yyyy")}`;
  return s;
}

// ---------- times ----------

/** UTC instant → "YYYY-MM-DDTHH:mm" in a zone, for <input type="datetime-local">. */
export function toLocalInput(iso: string, zone: string): string {
  return DateTime.fromISO(iso, { zone: "utc" }).setZone(zone).toFormat("yyyy-LL-dd'T'HH:mm");
}

/** "YYYY-MM-DDTHH:mm" in a zone → UTC instant. */
export function fromLocalInput(local: string, zone: string): string {
  const dt = DateTime.fromISO(local, { zone });
  if (!dt.isValid) throw new Error("invalid date");
  return dt.toUTC().toISO({ suppressMilliseconds: true })!;
}

export const addDays = (date: string, n: number) => DateTime.fromISO(date, { zone: "utc" }).plus({ days: n }).toISODate()!;
export const daysBetween = (a: string, b: string) =>
  Math.round(DateTime.fromISO(b, { zone: "utc" }).diff(DateTime.fromISO(a, { zone: "utc" }), "days").days);

/**
 * Shifts a series' start/end by the same wall-clock amount an occurrence was
 * moved, for "all events" edits made from one occurrence (moving the series
 * keeps each occurrence's local time, across daylight-saving changes).
 */
export function shiftSeries(
  series: { allDay: boolean; start: string; end: string; timezone: string },
  from: { start: string },
  to: { start: string; end: string },
): { start: string; end: string } {
  if (series.allDay) {
    const d = daysBetween(from.start.slice(0, 10), to.start.slice(0, 10));
    const len = daysBetween(to.start.slice(0, 10), to.end.slice(0, 10));
    const start = addDays(series.start, d);
    return { start, end: addDays(start, Math.max(1, len)) };
  }
  const z = series.timezone;
  const oldLocal = DateTime.fromISO(from.start, { zone: "utc" }).setZone(z);
  const newLocal = DateTime.fromISO(to.start, { zone: "utc" }).setZone(z);
  // Difference in local wall-clock terms (days + minutes), so DST doesn't skew it.
  const days = Math.round(newLocal.startOf("day").diff(oldLocal.startOf("day"), "days").days);
  const minutes = newLocal.hour * 60 + newLocal.minute - (oldLocal.hour * 60 + oldLocal.minute);
  const s = DateTime.fromISO(series.start, { zone: "utc" }).setZone(z).plus({ days }).plus({ minutes });
  const durMs = new Date(to.end).getTime() - new Date(to.start).getTime();
  return { start: s.toUTC().toISO({ suppressMilliseconds: true })!, end: new Date(s.toMillis() + durMs).toISOString() };
}

// ---------- reminders ----------

export const REMINDER_CHOICES = [0, 5, 10, 15, 30, 60, 120, 1440, 2880, 10080];

export function reminderLabel(min: number): string {
  if (min === 0) return "At the start";
  if (min % 10080 === 0) return `${min / 10080} week${min === 10080 ? "" : "s"} before`;
  if (min % 1440 === 0) return `${min / 1440} day${min === 1440 ? "" : "s"} before`;
  if (min % 60 === 0) return `${min / 60} hour${min === 60 ? "" : "s"} before`;
  return `${min} minutes before`;
}

// ---------- birthdays ----------

export const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

export function daysAway(n: number): string {
  if (n === 0) return "Today";
  if (n === 1) return "Tomorrow";
  if (n < 7) return `In ${n} days`;
  if (n < 14) return "Next week";
  if (n < 60) return `In ${Math.round(n / 7)} weeks`;
  return `In ${Math.round(n / 30.4)} months`;
}

export const daysInMonth = (month: number, year?: number | null) => new Date(Date.UTC(year ?? 2024, month, 0)).getUTCDate();
