import { describe, expect, it, vi, afterEach } from "vitest";
import { birthdayOccurrences, createBirthday, listBirthdays, updateBirthday } from "../src/core/birthdays.js";
import { upcomingReminders } from "../src/core/reminders.js";
import { d, freshDb } from "./helpers.js";

afterEach(() => vi.useRealTimers());

describe("birthdays", () => {
  it("lists birthdays soonest first with age and days until", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(d("2026-12-17T12:00:00Z"));
    const { db, run } = freshDb();
    run((c) => createBirthday(c, db, { name: "Anna", month: 1, day: 3, year: 1992 }));
    run((c) => createBirthday(c, db, { name: "Ben", month: 12, day: 17 }));
    run((c) => createBirthday(c, db, { name: "Cat", month: 12, day: 20, year: 2000 }));
    const list = listBirthdays(db);
    expect(list.map((b) => [b.name, b.nextDate, b.daysUntil, b.turns])).toEqual([
      ["Ben", "2026-12-17", 0, null],
      ["Cat", "2026-12-20", 3, 26],
      ["Anna", "2027-01-03", 17, 35],
    ]);
  });

  it("shows birthdays on the calendar every year, 29 February on the 28th in other years", () => {
    const { db, run } = freshDb();
    run((c) => createBirthday(c, db, { name: "Leap", month: 2, day: 29, year: 2000 }));
    const occ = birthdayOccurrences(db, d("2027-01-01T00:00:00Z"), d("2029-01-01T00:00:00Z"));
    expect(occ.map((o) => [o.start, o.title])).toEqual([
      ["2027-02-28", "Leap's birthday (27)"],
      ["2028-02-29", "Leap's birthday (28)"],
    ]);
  });

  it("validates dates", () => {
    const { db, run } = freshDb();
    expect(() => run((c) => createBirthday(c, db, { name: "X", month: 2, day: 30 }))).toThrow(/day must be/);
    expect(() => run((c) => createBirthday(c, db, { name: "X", month: 2, day: 29, year: 2001 }))).toThrow(/no 29 February/);
    expect(() => run((c) => createBirthday(c, db, { name: "", month: 2, day: 2 }))).toThrow(/name/);
  });

  it("produces reminders at the chosen time", () => {
    const { db, run } = freshDb();
    const b = run((c) => createBirthday(c, db, { name: "Dan", month: 6, day: 10 }));
    let r = upcomingReminders(db, d("2026-06-01T00:00:00Z"), d("2026-06-30T00:00:00Z"));
    expect(r.map((x) => [x.fireAt, x.title])).toEqual([["2026-06-10T08:00:00.000Z", "Dan's birthday"]]);
    run((c) => updateBirthday(c, db, b.id, { reminder: { daysBefore: 2, time: "18:30" } }));
    r = upcomingReminders(db, d("2026-06-01T00:00:00Z"), d("2026-06-30T00:00:00Z"));
    expect(r[0].fireAt).toBe("2026-06-08T17:30:00.000Z");
    run((c) => updateBirthday(c, db, b.id, { reminder: null }));
    expect(upcomingReminders(db, d("2026-06-01T00:00:00Z"), d("2026-06-30T00:00:00Z"))).toHaveLength(0);
  });
});
