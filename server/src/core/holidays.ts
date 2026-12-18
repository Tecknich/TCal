import { DateTime } from "luxon";
import type { DB } from "./sql.js";
import { HOLIDAYS_CALENDAR_ID } from "./calendars.js";
import { defaultZone } from "./settings.js";
import { addDays } from "./time.js";


/** "federal": a US federal holiday (banks, post offices and federal offices close). "observance": a widely marked day that is not a day off. */
export type HolidayType = "federal" | "observance";

export interface HolidayOccurrence {
  id: string;
  kind: "holiday";
  calendarId: typeof HOLIDAYS_CALENDAR_ID;
  title: string;
  holidayType: HolidayType;
  /** True for the weekday a federal holiday is observed on when it falls on a weekend. */
  observed: boolean;
  allDay: true;
  start: string;
  end: string;
}

interface Rule {
  key: string;
  title: string;
  type: HolidayType;
  /** Date in `year`, or null when the day is not marked that year. */
  date: (year: number) => string | null;
}

const ymd = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
/** ISO weekday of a date: 1 = Monday … 7 = Sunday. */
const weekday = (date: string) => DateTime.fromISO(date, { zone: "utc" }).weekday;

/** The nth (1-based) given weekday of a month; n = -1 is the last one. */
export function nthWeekday(year: number, month: number, isoWeekday: number, n: number): string {
  if (n > 0) {
    const first = weekday(ymd(year, month, 1));
    return ymd(year, month, 1 + ((isoWeekday - first + 7) % 7) + (n - 1) * 7);
  }
  const lastDay = DateTime.utc(year, month, 1).daysInMonth!;
  const last = weekday(ymd(year, month, lastDay));
  return ymd(year, month, lastDay - ((last - isoWeekday + 7) % 7));
}

/** Western (Gregorian) Easter Sunday, by the anonymous Gregorian algorithm. */
export function easter(year: number): string {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return ymd(year, month, day);
}

const fixed = (m: number, d: number) => (y: number) => ymd(y, m, d);
const nth = (m: number, wd: number, n: number) => (y: number) => nthWeekday(y, m, wd, n);
const since = (first: number, f: (y: number) => string) => (y: number) => (y >= first ? f(y) : null);
const MON = 1;
const THU = 4;
const SUN = 7;

// Federal holidays per 5 U.S.C. 6103, in their current form (the Monday holidays date from 1971).
const RULES: Rule[] = [
  { key: "new-years-day", title: "New Year's Day", type: "federal", date: fixed(1, 1) },
  { key: "mlk-day", title: "Martin Luther King Jr. Day", type: "federal", date: since(1986, nth(1, MON, 3)) },
  { key: "groundhog-day", title: "Groundhog Day", type: "observance", date: fixed(2, 2) },
  { key: "valentines-day", title: "Valentine's Day", type: "observance", date: fixed(2, 14) },
  { key: "presidents-day", title: "Presidents' Day", type: "federal", date: since(1971, nth(2, MON, 3)) },
  { key: "dst-start", title: "Daylight saving time starts", type: "observance", date: since(2007, nth(3, SUN, 2)) },
  { key: "st-patricks-day", title: "St. Patrick's Day", type: "observance", date: fixed(3, 17) },
  { key: "easter", title: "Easter Sunday", type: "observance", date: easter },
  { key: "tax-day", title: "Tax Day", type: "observance", date: (y) => taxDay(y) },
  { key: "mothers-day", title: "Mother's Day", type: "observance", date: nth(5, SUN, 2) },
  { key: "memorial-day", title: "Memorial Day", type: "federal", date: since(1971, nth(5, MON, -1)) },
  { key: "fathers-day", title: "Father's Day", type: "observance", date: nth(6, SUN, 3) },
  { key: "juneteenth", title: "Juneteenth", type: "federal", date: since(2021, fixed(6, 19)) },
  { key: "independence-day", title: "Independence Day", type: "federal", date: fixed(7, 4) },
  { key: "labor-day", title: "Labor Day", type: "federal", date: nth(9, MON, 1) },
  { key: "columbus-day", title: "Columbus Day", type: "federal", date: since(1971, nth(10, MON, 2)) },
  { key: "halloween", title: "Halloween", type: "observance", date: fixed(10, 31) },
  { key: "dst-end", title: "Daylight saving time ends", type: "observance", date: since(2007, nth(11, SUN, 1)) },
  // Tuesday after the first Monday in November, in even years (federal general elections).
  { key: "election-day", title: "Election Day", type: "observance", date: (y) => (y % 2 === 0 ? addDays(nthWeekday(y, 11, MON, 1), 1) : null) },
  { key: "veterans-day", title: "Veterans Day", type: "federal", date: fixed(11, 11) },
  { key: "thanksgiving", title: "Thanksgiving Day", type: "federal", date: nth(11, THU, 4) },
  { key: "christmas-eve", title: "Christmas Eve", type: "observance", date: fixed(12, 24) },
  { key: "christmas", title: "Christmas Day", type: "federal", date: fixed(12, 25) },
  { key: "new-years-eve", title: "New Year's Eve", type: "observance", date: fixed(12, 31) },
];

/**
 * Federal tax filing deadline: 15 April, moved to the next business day when
 * that is a weekend or Emancipation Day (16 April in DC, observed on a weekday).
 */
function taxDay(year: number): string {
  const emancipation = observedDate(ymd(year, 4, 16));
  let d = ymd(year, 4, 15);
  while (weekday(d) >= 6 || d === emancipation) d = addDays(d, 1);
  return d;
}

/** Weekday a federal holiday is observed on: Saturday moves to Friday, Sunday to Monday. */
function observedDate(date: string): string {
  const wd = weekday(date);
  return wd === 6 ? addDays(date, -1) : wd === 7 ? addDays(date, 1) : date;
}

/** Every holiday of a calendar year, by date, observed days included. */
export function holidaysInYear(year: number): HolidayOccurrence[] {
  const out: HolidayOccurrence[] = [];
  const add = (r: Rule, date: string, observed: boolean) =>
    out.push({
      id: `holiday:${r.key}${observed ? "-observed" : ""}:${date}`,
      kind: "holiday",
      calendarId: HOLIDAYS_CALENDAR_ID,
      title: observed ? `${r.title} (observed)` : r.title,
      holidayType: r.type,
      observed,
      allDay: true,
      start: date,
      end: addDays(date, 1),
    });
  // Look one year either side so an observed day that crosses New Year (1 Jan on a Saturday is observed 31 Dec) lands in the right year.
  for (const y of [year - 1, year, year + 1]) {
    for (const r of RULES) {
      const date = r.date(y);
      if (!date) continue;
      if (y === year) add(r, date, false);
      if (r.type === "federal") {
        const obs = observedDate(date);
        if (obs !== date && obs.startsWith(`${year}-`)) add(r, obs, true);
      }
    }
  }
  return out.sort((a, b) => a.start.localeCompare(b.start) || Number(a.observed) - Number(b.observed));
}

/**
 * Holidays overlapping [from, to), dates taken in the calendar's timezone.
 * Shown whether or not the calendar is visible; clients hide them like any hidden calendar.
 */
export function holidayOccurrences(db: DB, from: Date, to: Date, q?: string): HolidayOccurrence[] {
  const tz = defaultZone(db);
  const first = DateTime.fromJSDate(from).setZone(tz).toISODate()!;
  const last = DateTime.fromJSDate(new Date(to.getTime() - 1)).setZone(tz).toISODate()!;
  const needle = q?.toLowerCase();
  const out: HolidayOccurrence[] = [];
  for (let y = Number(first.slice(0, 4)); y <= Number(last.slice(0, 4)); y++) {
    for (const h of holidaysInYear(y)) {
      if (h.start < first || h.start > last) continue;
      if (needle && !h.title.toLowerCase().includes(needle)) continue;
      out.push(h);
    }
  }
  return out;
}
