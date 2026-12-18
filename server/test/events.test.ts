import { describe, expect, it } from "vitest";
import { createEvent, deleteEvent, getEvent, listOccurrences, restoreEvent, updateEvent } from "../src/core/events.js";
import { d, freshDb } from "./helpers.js";

describe("events", () => {
  it("creates timed events from local wall-clock time", () => {
    const { db, cal, run } = freshDb();
    const ev = run((c) => createEvent(c, db, { calendarId: cal, title: "Dentist", start: "2026-07-01T09:30" }));
    expect(ev.start).toBe("2026-07-01T08:30:00.000Z"); // BST
    expect(ev.end).toBe("2026-07-01T09:30:00.000Z"); // default 1h
    expect(ev.startLocal).toBe("2026-07-01T09:30:00+01:00");
  });

  it("keeps weekly events at the same local time across daylight saving", () => {
    const { db, cal, run } = freshDb();
    run((c) => createEvent(c, db, { calendarId: cal, title: "Gym", start: "2026-03-20T18:00", rrule: "FREQ=WEEKLY" }));
    const occ = listOccurrences(db, { from: d("2026-03-19T00:00:00Z"), to: d("2026-04-05T00:00:00Z") });
    expect(occ.map((o) => o.startLocal)).toEqual([
      "2026-03-20T18:00:00Z".replace("Z", "+00:00"),
      "2026-03-27T18:00:00+00:00",
      "2026-04-03T18:00:00+01:00",
    ]);
    expect(occ[2].start).toBe("2026-04-03T17:00:00.000Z");
  });

  it("lists all-day and multi-day events overlapping the range", () => {
    const { db, cal, run } = freshDb();
    run((c) => createEvent(c, db, { calendarId: cal, title: "Trip", allDay: true, start: "2026-05-01", end: "2026-05-04" }));
    expect(listOccurrences(db, { from: d("2026-05-03T00:00:00+01:00"), to: d("2026-05-04T00:00:00+01:00") })).toHaveLength(1);
    expect(listOccurrences(db, { from: d("2026-05-04T00:00:00+01:00"), to: d("2026-05-05T00:00:00+01:00") })).toHaveLength(0);
  });

  it("edits and cancels a single occurrence", () => {
    const { db, cal, run } = freshDb();
    const ev = run((c) => createEvent(c, db, { calendarId: cal, title: "Standup", start: "2026-01-05T09:00", end: "2026-01-05T09:15", rrule: "FREQ=DAILY;COUNT=5" }));
    const all = listOccurrences(db, { from: d("2026-01-01"), to: d("2026-02-01") });
    expect(all).toHaveLength(5);
    run((c) => updateEvent(c, db, ev.id, { title: "Standup (long)", end: "2026-01-06T10:00" }, { scope: "this", occurrence: all[1].occurrence }));
    run((c) => deleteEvent(c, db, ev.id, { scope: "this", occurrence: all[2].occurrence }));
    const after = listOccurrences(db, { from: d("2026-01-01"), to: d("2026-02-01") });
    expect(after.map((o) => o.title)).toEqual(["Standup", "Standup (long)", "Standup", "Standup"]);
    expect(after[1].modified).toBe(true);
    expect(after[1].end).toBe("2026-01-06T10:00:00.000Z");
    expect(getEvent(db, ev.id).exceptions).toHaveLength(2);
  });

  it("moves a single occurrence to another day", () => {
    const { db, cal, run } = freshDb();
    const ev = run((c) => createEvent(c, db, { calendarId: cal, title: "Call", start: "2026-01-05T09:00", rrule: "FREQ=WEEKLY;COUNT=3" }));
    run((c) => updateEvent(c, db, ev.id, { start: "2026-01-15T14:00" }, { scope: "this", occurrence: "2026-01-12T09:00:00.000Z" }));
    const week = listOccurrences(db, { from: d("2026-01-12"), to: d("2026-01-19") });
    expect(week).toHaveLength(1);
    expect(week[0].start).toBe("2026-01-15T14:00:00.000Z");
    expect(week[0].end).toBe("2026-01-15T15:00:00.000Z");
    // Seen from a range that only covers the moved-to day.
    expect(listOccurrences(db, { from: d("2026-01-15"), to: d("2026-01-16") })).toHaveLength(1);
  });

  it("splits a series for 'this and following' edits", () => {
    const { db, cal, run } = freshDb();
    const ev = run((c) => createEvent(c, db, { calendarId: cal, title: "Class", start: "2026-01-05T18:00", rrule: "FREQ=WEEKLY;COUNT=6" }));
    const fresh = run((c) =>
      updateEvent(c, db, ev.id, { title: "Class (new room)", start: "2026-01-19T19:00" }, { scope: "following", occurrence: "2026-01-19T18:00:00.000Z" }),
    );
    expect(fresh.id).not.toBe(ev.id);
    expect(fresh.rrule).toBe("FREQ=WEEKLY;COUNT=4");
    const occ = listOccurrences(db, { from: d("2026-01-01"), to: d("2026-03-01") });
    expect(occ.map((o) => `${o.title}@${o.startLocal!.slice(0, 16)}`)).toEqual([
      "Class@2026-01-05T18:00",
      "Class@2026-01-12T18:00",
      "Class (new room)@2026-01-19T19:00",
      "Class (new room)@2026-01-26T19:00",
      "Class (new room)@2026-02-02T19:00",
      "Class (new room)@2026-02-09T19:00",
    ]);
  });

  it("carries single-occurrence edits along when the whole series moves", () => {
    const { db, cal, run } = freshDb();
    const ev = run((c) => createEvent(c, db, { calendarId: cal, title: "Run", start: "2026-02-02T07:00", rrule: "FREQ=DAILY;COUNT=3" }));
    run((c) => updateEvent(c, db, ev.id, { title: "Long run" }, { scope: "this", occurrence: "2026-02-03T07:00:00.000Z" }));
    run((c) => updateEvent(c, db, ev.id, { start: "2026-02-02T06:30" }, { scope: "all" }));
    const occ = listOccurrences(db, { from: d("2026-02-01"), to: d("2026-02-10") });
    expect(occ.map((o) => `${o.title}@${o.start}`)).toEqual([
      "Run@2026-02-02T06:30:00.000Z",
      "Long run@2026-02-03T06:30:00.000Z",
      "Run@2026-02-04T06:30:00.000Z",
    ]);
  });

  it("deletes this and following occurrences", () => {
    const { db, cal, run } = freshDb();
    const ev = run((c) => createEvent(c, db, { calendarId: cal, title: "X", allDay: true, start: "2026-03-01", rrule: "FREQ=DAILY" }));
    run((c) => deleteEvent(c, db, ev.id, { scope: "following", occurrence: "2026-03-04" }));
    expect(listOccurrences(db, { from: d("2026-02-01"), to: d("2026-04-01") }).map((o) => o.start)).toEqual([
      "2026-03-01",
      "2026-03-02",
      "2026-03-03",
    ]);
  });

  it("soft-deletes and restores", () => {
    const { db, cal, run } = freshDb();
    const ev = run((c) => createEvent(c, db, { calendarId: cal, title: "Y", start: "2026-03-01T10:00" }));
    run((c) => deleteEvent(c, db, ev.id));
    expect(listOccurrences(db, { from: d("2026-03-01"), to: d("2026-03-02") })).toHaveLength(0);
    run((c) => restoreEvent(c, db, ev.id));
    expect(listOccurrences(db, { from: d("2026-03-01"), to: d("2026-03-02") })).toHaveLength(1);
  });

  it("searches title, location and notes", () => {
    const { db, cal, run } = freshDb();
    run((c) => createEvent(c, db, { calendarId: cal, title: "Lunch", location: "Dishoom", start: "2026-03-01T12:00" }));
    run((c) => createEvent(c, db, { calendarId: cal, title: "Work", start: "2026-03-02T12:00" }));
    expect(listOccurrences(db, { from: d("2026-01-01"), to: d("2027-01-01"), q: "dish" }).map((o) => o.title)).toEqual(["Lunch"]);
  });

  it("rejects bad input", () => {
    const { db, cal, run } = freshDb();
    expect(() => run((c) => createEvent(c, db, { calendarId: cal, title: "Z", start: "2026-03-01T10:00", end: "2026-03-01T09:00" }))).toThrow(/after start/);
    expect(() => run((c) => createEvent(c, db, { calendarId: cal, title: "Z", start: "2026-03-01T10:00", rrule: "FREQ=SOMETIMES" }))).toThrow(/RRULE/);
    expect(() => run((c) => createEvent(c, db, { calendarId: "birthdays", title: "Z", start: "2026-03-01T10:00" }))).toThrow(/Birthdays/);
  });
});
