import { describe, expect, it } from "vitest";
import { listAgenda } from "../src/core/agenda.js";
import { assertWritableCalendar, deleteCalendar, getCalendar, updateCalendar } from "../src/core/calendars.js";
import { easter, holidayOccurrences, holidaysInYear } from "../src/core/holidays.js";
import { exportIcs } from "../src/core/ical.js";
import { d, freshDb } from "./helpers.js";

const dates = (year: number) => Object.fromEntries(holidaysInYear(year).map((h) => [h.title, h.start]));

describe("US holidays", () => {
  it("dates the 2026 federal holidays, with weekend ones observed on a weekday", () => {
    const fed = holidaysInYear(2026).filter((h) => h.holidayType === "federal").map((h) => [h.start, h.title]);
    expect(fed).toEqual([
      ["2026-01-01", "New Year's Day"],
      ["2026-01-19", "Martin Luther King Jr. Day"],
      ["2026-02-16", "Presidents' Day"],
      ["2026-05-25", "Memorial Day"],
      ["2026-06-19", "Juneteenth"],
      ["2026-07-03", "Independence Day (observed)"],
      ["2026-07-04", "Independence Day"],
      ["2026-09-07", "Labor Day"],
      ["2026-10-12", "Columbus Day"],
      ["2026-11-11", "Veterans Day"],
      ["2026-11-26", "Thanksgiving Day"],
      ["2026-12-25", "Christmas Day"],
    ]);
  });

  it("dates the observances", () => {
    const y = dates(2026);
    expect(y["Valentine's Day"]).toBe("2026-02-14");
    expect(y["Daylight saving time starts"]).toBe("2026-03-08");
    expect(y["Easter Sunday"]).toBe("2026-04-05");
    expect(y["Tax Day"]).toBe("2026-04-15");
    expect(y["Mother's Day"]).toBe("2026-05-10");
    expect(y["Father's Day"]).toBe("2026-06-21");
    expect(y["Halloween"]).toBe("2026-10-31");
    expect(y["Daylight saving time ends"]).toBe("2026-11-01");
    expect(y["Election Day"]).toBe("2026-11-03");
    expect(y["Christmas Eve"]).toBe("2026-12-24");
    expect(y["New Year's Eve"]).toBe("2026-12-31");
    expect(dates(2027)["Election Day"]).toBeUndefined();
    expect(dates(2023)["Tax Day"]).toBe("2023-04-18"); // 15th a Saturday, Emancipation Day observed Monday 17th
  });

  it("puts New Year's Day observed in the year before when 1 January is a Saturday", () => {
    const y27 = holidaysInYear(2027).map((h) => [h.start, h.title]);
    expect(y27).toContainEqual(["2027-12-24", "Christmas Day (observed)"]);
    expect(y27).toContainEqual(["2027-12-31", "New Year's Day (observed)"]);
    expect(holidaysInYear(2028).some((h) => h.observed && h.title.startsWith("New Year's"))).toBe(false);
  });

  it("computes Easter", () => {
    expect([2024, 2025, 2026, 2027, 2038].map(easter)).toEqual(["2024-03-31", "2025-04-20", "2026-04-05", "2027-03-28", "2038-04-25"]);
  });

  it("only includes holidays that existed that year", () => {
    expect(dates(2020)["Juneteenth"]).toBeUndefined();
    expect(dates(2021)["Juneteenth"]).toBe("2021-06-19");
    expect(dates(1985)["Martin Luther King Jr. Day"]).toBeUndefined();
  });

  it("shows on the agenda, filtered by calendar and text", () => {
    const { db } = freshDb();
    const range = { from: d("2026-11-01T00:00:00Z"), to: d("2026-12-01T00:00:00Z") };
    expect(holidayOccurrences(db, range.from, range.to).map((h) => h.title)).toEqual([
      "Daylight saving time ends",
      "Election Day",
      "Veterans Day",
      "Thanksgiving Day",
    ]);
    expect(listAgenda(db, { ...range, calendarIds: ["birthdays"] })).toEqual([]);
    expect(listAgenda(db, { ...range, calendarIds: ["holidays"], q: "thanks" })).toMatchObject([{ kind: "holiday", calendarId: "holidays", start: "2026-11-26", end: "2026-11-27", holidayType: "federal" }]);
  });

  it("is a built-in calendar that can be renamed, recoloured and hidden but not written to or deleted", () => {
    const { db, run } = freshDb();
    expect(getCalendar(db, "holidays")).toMatchObject({ name: "US Holidays", builtin: true, visible: true });
    run((c) => updateCalendar(c, db, "holidays", { visible: false, color: "#123456" }));
    expect(getCalendar(db, "holidays")).toMatchObject({ visible: false, color: "#123456" });
    expect(() => assertWritableCalendar(db, "holidays")).toThrow(/read-only/);
    expect(() => run((c) => deleteCalendar(c, db, "holidays"))).toThrow(/cannot be deleted/);
  });

  it("is exported to .ics only when asked for", () => {
    const { db } = freshDb();
    expect(exportIcs(db)).not.toContain("HOLIDAY");
    const ics = exportIcs(db, { calendarIds: ["__none__"], birthdays: false, holidays: true });
    expect(ics).toContain("SUMMARY:Thanksgiving Day");
    expect(ics).toContain("CATEGORIES:HOLIDAY");
  });
});
