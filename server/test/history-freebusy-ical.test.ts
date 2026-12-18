import { describe, expect, it } from "vitest";
import { createBirthday, deleteBirthday, listBirthdays } from "../src/core/birthdays.js";
import { createCalendar } from "../src/core/calendars.js";
import { createEvent, deleteEvent, listOccurrences, updateEvent } from "../src/core/events.js";
import { findFreeTime } from "../src/core/freebusy.js";
import { changesSince, listHistory, revertChange } from "../src/core/history.js";
import { exportIcs, importIcs } from "../src/core/ical.js";
import { upcomingReminders } from "../src/core/reminders.js";
import { d, freshDb } from "./helpers.js";

describe("history", () => {
  it("reverts deletes, edits and series splits", () => {
    const { db, cal, run } = freshDb();
    const ev = run((c) => createEvent(c, db, { calendarId: cal, title: "A", start: "2026-01-05T10:00", rrule: "FREQ=DAILY;COUNT=4" }), "create");
    const before = listOccurrences(db, { from: d("2026-01-01"), to: d("2026-02-01") }).map((o) => `${o.title}@${o.start}`);
    run((c) => updateEvent(c, db, ev.id, { title: "B" }, { scope: "following", occurrence: "2026-01-07T10:00:00.000Z" }), "update");
    expect(listOccurrences(db, { from: d("2026-01-01"), to: d("2026-02-01") }).map((o) => o.title)).toEqual(["A", "A", "B", "B"]);
    const [split] = listHistory(db, 1);
    expect(split.summary).toBe("update: A");
    run((c) => revertChange(c, db, split.id), "revert");
    expect(listOccurrences(db, { from: d("2026-01-01"), to: d("2026-02-01") }).map((o) => `${o.title}@${o.start}`)).toEqual(before);

    run((c) => deleteEvent(c, db, ev.id), "delete");
    expect(listOccurrences(db, { from: d("2026-01-01"), to: d("2026-02-01") })).toHaveLength(0);
    run((c) => revertChange(c, db, listHistory(db, 1)[0].id), "revert");
    expect(listOccurrences(db, { from: d("2026-01-01"), to: d("2026-02-01") })).toHaveLength(4);
  });

  it("reverts birthday deletes and reports changes since a cursor", () => {
    const { db, run } = freshDb();
    const start = changesSince(db, 0).cursor;
    const b = run((c) => createBirthday(c, db, { name: "Eve", month: 3, day: 3 }));
    run((c) => deleteBirthday(c, db, b.id), "delete");
    expect(listBirthdays(db)).toHaveLength(0);
    run((c) => revertChange(c, db, listHistory(db, 1)[0].id));
    expect(listBirthdays(db)).toHaveLength(1);
    expect(changesSince(db, start).birthdays).toEqual([b.id]);
  });
});

describe("free time", () => {
  it("finds gaps inside the daily window, ignoring all-day events", () => {
    const { db, cal, run } = freshDb("UTC");
    run((c) => createEvent(c, db, { calendarId: cal, title: "M1", start: "2026-01-05T09:00", end: "2026-01-05T12:00" }));
    run((c) => createEvent(c, db, { calendarId: cal, title: "M2", start: "2026-01-05T11:00", end: "2026-01-05T13:00" }));
    run((c) => createEvent(c, db, { calendarId: cal, title: "Holiday", allDay: true, start: "2026-01-05" }));
    const slots = findFreeTime(db, { from: d("2026-01-05T00:00:00Z"), to: d("2026-01-06T00:00:00Z"), duration: 60 });
    expect(slots.map((s) => [s.start.slice(11, 16), s.end.slice(11, 16)])).toEqual([
      ["08:00", "09:00"],
      ["13:00", "20:00"],
    ]);
  });
});

describe("ics", () => {
  it("round-trips events, exceptions and reminders, and re-import updates instead of duplicating", () => {
    const { db, cal, run } = freshDb();
    const ev = run((c) => createEvent(c, db, { calendarId: cal, title: "Weekly; sync", notes: "line1\nline2", start: "2026-03-23T09:00", rrule: "FREQ=WEEKLY;COUNT=4", reminders: [10] }));
    run((c) => updateEvent(c, db, ev.id, { title: "Moved sync", start: "2026-04-01T15:00" }, { scope: "this", occurrence: "2026-03-30T08:00:00.000Z" }));
    run((c) => deleteEvent(c, db, ev.id, { scope: "this", occurrence: "2026-04-06T08:00:00.000Z" }));
    run((c) => createEvent(c, db, { calendarId: cal, title: "Holiday", allDay: true, start: "2026-04-10", end: "2026-04-13" }));
    run((c) => createBirthday(c, db, { name: "Fay", month: 4, day: 2 }));
    const ics = exportIcs(db, { birthdays: false });
    expect(ics).toContain("RRULE:FREQ=WEEKLY;COUNT=4");
    expect(ics).toContain("DTSTART;TZID=Europe/London:20260323T090000");

    const other = run((c) => createCalendar(c, db, { name: "Imported" }));
    const range = { from: d("2026-03-01"), to: d("2026-05-01") };
    const r1 = run((c) => importIcs(c, db, other.id, ics));
    expect(r1).toMatchObject({ added: 2, updated: 0 });
    const r2 = run((c) => importIcs(c, db, other.id, ics));
    expect(r2).toMatchObject({ added: 0, updated: 2 });
    const pick = (id: string) =>
      listOccurrences(db, { ...range, calendarIds: [id] }).map((o) => `${o.title}|${o.start}|${o.end}|${o.reminders}`);
    expect(pick(other.id)).toEqual(pick(cal));
    expect(pick(other.id)).toHaveLength(4);
    expect(listOccurrences(db, { ...range, calendarIds: [other.id], q: "line2" })).toHaveLength(3);
    expect(exportIcs(db)).toContain("SUMMARY:Fay's birthday");
  });

  it("reports what it drops", () => {
    const { db, cal, run } = freshDb();
    const ics = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      "UID:abc",
      "DTSTART:20260105T100000Z",
      "DTEND:20260105T110000Z",
      "SUMMARY:Meeting",
      "ATTENDEE:mailto:a@example.com",
      "ATTENDEE:mailto:b@example.com",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    const r = run((c) => importIcs(c, db, cal, ics));
    expect(r).toEqual({ added: 1, updated: 0, skipped: 0, dropped: { attendees: 2 } });
    expect(upcomingReminders(db, d("2026-01-01"), d("2026-02-01"))).toHaveLength(0);
  });
});
