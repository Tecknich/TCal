import type { DB } from "../db.js";
import { type BirthdayOccurrence, birthdayOccurrences } from "./birthdays.js";
import { BIRTHDAYS_CALENDAR_ID, BUILTIN_CALENDAR_IDS, HOLIDAYS_CALENDAR_ID } from "./calendars.js";
import { listOccurrences, type Occurrence, spanOf } from "./events.js";
import { type HolidayOccurrence, holidayOccurrences } from "./holidays.js";
import { defaultZone } from "./settings.js";

export type AnyOccurrence = Occurrence | BirthdayOccurrence | HolidayOccurrence;

/**
 * Everything on the calendar overlapping [from, to): events (repeating ones
 * expanded), birthdays and holidays, in time order, all-day entries first on
 * a day. `calendarIds` limits it to those calendars; default all.
 */
export function listAgenda(db: DB, opts: { from: Date; to: Date; calendarIds?: string[]; q?: string }): AnyOccurrence[] {
  const { from, to, calendarIds: ids, q } = opts;
  const wants = (id: string) => !ids || ids.includes(id);
  const evCals = ids?.filter((i) => !BUILTIN_CALENDAR_IDS.includes(i));
  const items: AnyOccurrence[] = ids && evCals!.length === 0 ? [] : listOccurrences(db, { from, to, calendarIds: evCals, q });
  if (wants(BIRTHDAYS_CALENDAR_ID)) items.push(...birthdayOccurrences(db, from, to, q));
  if (wants(HOLIDAYS_CALENDAR_ID)) items.push(...holidayOccurrences(db, from, to, q));
  const tz = defaultZone(db);
  const key = (o: AnyOccurrence) => spanOf(o, o.kind === "event" && !o.allDay ? o.timezone : tz)[0];
  return items.sort((a, b) => key(a) - key(b) || Number(b.allDay) - Number(a.allDay));
}
