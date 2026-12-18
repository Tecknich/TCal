import { describe, expect, it } from "vitest";
import { buildRrule, describeRrule, fromLocalInput, noRepeat, parseRrule, reminderLabel, shiftSeries, toLocalInput } from "./lib";

const NY = "America/New_York";

describe("repeat rules", () => {
  it("round-trips simple weekly rules", () => {
    const r = parseRrule("FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;COUNT=5", false, NY);
    expect(r).toMatchObject({ freq: "WEEKLY", interval: 2, byday: ["MO", "WE"], end: "count", count: 5 });
    expect(buildRrule(r, false, NY)).toBe("FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;COUNT=5");
  });

  it("writes UNTIL as the end of the last day in the zone for timed events", () => {
    const rule = buildRrule({ ...noRepeat(), freq: "DAILY", end: "until", until: "2027-03-01" }, false, NY);
    expect(rule).toBe("FREQ=DAILY;UNTIL=20270302T045959Z");
    expect(parseRrule(rule, false, NY).until).toBe("2027-03-01");
  });

  it("writes UNTIL as a date for all-day events", () => {
    expect(buildRrule({ ...noRepeat(), freq: "YEARLY", end: "until", until: "2030-01-05" }, true, NY)).toBe("FREQ=YEARLY;UNTIL=20300105");
  });

  it("keeps rules the form can't show as custom", () => {
    const r = parseRrule("FREQ=MONTHLY;BYDAY=TU;BYSETPOS=1", false, NY);
    expect(r.freq).toBe("custom");
    expect(buildRrule(r, false, NY)).toBe("FREQ=MONTHLY;BYDAY=TU;BYSETPOS=1");
  });

  it("describes rules", () => {
    expect(describeRrule(null, false, NY)).toBe("Does not repeat");
    expect(describeRrule("FREQ=WEEKLY;BYDAY=MO,FR", false, NY)).toBe("Weekly on Mon, Fri");
    expect(describeRrule("FREQ=DAILY;INTERVAL=3;COUNT=4", false, NY)).toBe("Every 3 days, 4 times");
  });
});

describe("times", () => {
  it("converts between UTC and the zone's wall clock", () => {
    expect(toLocalInput("2026-12-17T14:00:00Z", NY)).toBe("2026-12-17T09:00");
    expect(fromLocalInput("2026-07-01T09:00", NY)).toBe("2026-07-01T13:00:00Z");
  });

  it("moves a series by the occurrence's wall-clock change, across DST", () => {
    // Series starts in winter (UTC-5); the moved occurrence is in summer (UTC-4).
    const series = { allDay: false, start: "2027-01-06T14:00:00Z", end: "2027-01-06T15:00:00Z", timezone: NY };
    const moved = shiftSeries(series, { start: "2027-07-07T13:00:00Z" }, { start: "2027-07-07T14:00:00Z", end: "2027-07-07T15:30:00Z" });
    // 09:00 → 10:00 local, 90 minutes long.
    expect(moved).toEqual({ start: "2027-01-06T15:00:00Z", end: "2027-01-06T16:30:00.000Z" });
  });

  it("moves all-day series by days", () => {
    const series = { allDay: true, start: "2027-01-01", end: "2027-01-02", timezone: NY };
    expect(shiftSeries(series, { start: "2027-02-01" }, { start: "2027-02-03", end: "2027-02-05" })).toEqual({ start: "2027-01-03", end: "2027-01-05" });
  });
});

describe("reminder labels", () => {
  it("reads well", () => {
    expect(reminderLabel(0)).toBe("At the start");
    expect(reminderLabel(10)).toBe("10 minutes before");
    expect(reminderLabel(60)).toBe("1 hour before");
    expect(reminderLabel(2880)).toBe("2 days before");
    expect(reminderLabel(10080)).toBe("1 week before");
  });
});
