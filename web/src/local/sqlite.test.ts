// The phone's database: sql.js behind the better-sqlite3-like wrapper, running
// the server's calendar code.
import initSqlJs from "sql.js";
import { describe, expect, it } from "vitest";
import { ensureDefaultCalendar } from "../../../server/src/core/calendars";
import { handleDataRequest } from "../../../server/src/core/dataApi";
import { migrate } from "../../../server/src/core/schema";
import { setDefaultZone } from "../../../server/src/core/settings";
import { wrap } from "./sqlite";

async function open(bytes?: Uint8Array) {
  const SQL = await initSqlJs();
  const raw = new SQL.Database(bytes);
  let writes = 0;
  const db = wrap(raw, () => writes++);
  migrate(db);
  ensureDefaultCalendar(db);
  return { raw, db, writes: () => writes };
}

const call = (db: Parameters<typeof handleDataRequest>[0], method: string, url: string, body?: unknown) => {
  const u = new URL(url, "http://x");
  return handleDataRequest(db, {
    method,
    path: u.pathname,
    query: Object.fromEntries(u.searchParams),
    body,
    client: "device:iPhone",
  }) as never;
};

describe("phone database", () => {
  it("runs the calendar: repeats, edits, birthdays, undo, and survives a save and reload", async () => {
    const { raw, db, writes } = await open();
    setDefaultZone(db, "America/New_York");
    const cals = (
      call(db, "GET", "/calendars") as {
        items: { id: string; builtin: boolean; name: string }[];
      }
    ).items;
    const personal = cals.find((c) => !c.builtin)!;
    expect(personal.name).toBe("Personal");

    const ev = call(db, "POST", "/events", {
      calendarId: personal.id,
      title: "Gym",
      start: "2026-12-14T18:00",
      rrule: "FREQ=WEEKLY;BYDAY=MO,WE;COUNT=4",
      reminders: [30],
    }) as { id: string };
    call(db, "PATCH", `/events/${ev.id}?scope=this&occurrence=2026-12-16T23:00:00.000Z`, { title: "Gym (legs)" });
    call(db, "POST", "/birthdays", {
      name: "Alex",
      month: 12,
      day: 23,
      year: 1990,
    });
    expect(writes()).toBeGreaterThan(0);

    const week = (
      call(db, "GET", "/events?from=2026-12-14&to=2026-12-21") as {
        items: { title: string; kind: string }[];
      }
    ).items;
    expect(week.filter((o) => o.kind === "event").map((o) => o.title)).toEqual(["Gym", "Gym (legs)"]);
    const later = (
      call(db, "GET", "/events?from=2026-12-22&to=2026-12-24") as {
        items: { title: string }[];
      }
    ).items;
    expect(later.map((o) => o.title)).toContain("Alex's birthday (36)");
    expect(week.some((o) => o.kind === "holiday")).toBe(false);
    expect(
      (
        call(db, "GET", "/reminders?from=2026-12-14&to=2026-12-31") as {
          items: unknown[];
        }
      ).items,
    ).toHaveLength(5); // four gym sessions and the birthday's default reminder

    // A failed change leaves nothing behind (savepoint rollback).
    expect(() =>
      call(db, "POST", "/events", {
        calendarId: "nope",
        title: "x",
        start: "2026-12-15T10:00",
      }),
    ).toThrow();
    const hist = (
      call(db, "GET", "/history") as {
        items: { id: string; summary: string }[];
      }
    ).items;
    expect(hist[0].summary).toMatch(/birthday/);
    call(db, "POST", `/history/${hist[0].id}/revert`);
    expect((call(db, "GET", "/birthdays") as { items: unknown[] }).items).toHaveLength(0);

    // Save and reopen, as the app does across launches.
    const again = await open(raw.export());
    const after = (
      call(again.db, "GET", "/events?from=2026-12-14&to=2026-12-21") as {
        items: { title: string }[];
      }
    ).items.map((o) => o.title);
    expect(after).toContain("Gym (legs)");
    expect((call(again.db, "GET", "/settings") as { timezone: string }).timezone).toBe("America/New_York");

    // Export for moving to a server.
    expect(call(again.db, "GET", `/export.ics?calendar=${personal.id}`)).toMatch(/RRULE:FREQ=WEEKLY/);
  });
});
