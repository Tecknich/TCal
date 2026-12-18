// The standalone iPhone app runs core/dataApi.ts instead of the HTTP server.
// These tests run the same requests both ways against one database and
// expect the same answers, so the two can't drift apart.
import type { FastifyInstance } from "fastify";
import { beforeEach, describe, expect, it } from "vitest";
import { setupCode } from "../src/core/auth.js";
import { type DataRequest, handleDataRequest } from "../src/core/dataApi.js";
import { AppError } from "../src/core/errors.js";
import { setDefaultZone } from "../src/core/settings.js";
import { openDb } from "../src/db.js";
import { buildApp } from "../src/http/app.js";

let app: FastifyInstance;
let db: ReturnType<typeof openDb>;
let cookie = "";

beforeEach(async () => {
  db = openDb(":memory:");
  setDefaultZone(db, "Europe/London");
  app = await buildApp({ db });
  const s = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { password: "correct horse battery", setupCode: setupCode(db)! } });
  cookie = `tcal_session=${s.cookies.find((c) => c.name === "tcal_session")!.value}`;
});

const split = (url: string) => {
  const u = new URL(url, "http://x");
  return { path: u.pathname.replace(/^\/api\/v1/, ""), query: Object.fromEntries(u.searchParams) };
};

async function viaServer(method: string, url: string, body?: unknown) {
  const res = await app.inject({ method: method as "GET", url, headers: { cookie }, ...(body === undefined ? {} : { payload: body as object }) });
  const ct = res.headers["content-type"]?.toString() ?? "";
  return { status: res.statusCode, body: ct.includes("json") ? res.json() : res.body };
}

function viaLocal(method: string, url: string, body?: unknown) {
  const req: DataRequest = { method, ...split(url), body, client: "test" };
  try {
    return { status: 200, body: JSON.parse(JSON.stringify(handleDataRequest(db, req))) };
  } catch (e) {
    if (e instanceof AppError) return { status: e.status, body: { error: { code: e.code, message: e.message } } };
    throw e;
  }
}

/** Reads give the same answer both ways. */
async function same(url: string) {
  const a = await viaServer("GET", url);
  const b = viaLocal("GET", url);
  expect(b.status).toBe(a.status);
  if (url.startsWith("/api/v1/export.ics")) {
    const strip = (s: string) => s.replace(/DTSTAMP:\S+/g, "");
    expect(strip(b.body as string)).toBe(strip(a.body as string));
  } else if (typeof a.body === "object" && a.body) {
    // The server's response schemas drop internal fields; everything it sends must match.
    expect(b.body).toMatchObject(a.body);
  } else expect(b.body).toEqual(a.body);
  return a.body;
}

describe("data API without HTTP", () => {
  it("answers like the server for every calendar route", async () => {
    const cal = viaLocal("POST", "/api/v1/calendars", { name: "Work", color: "#e67c73" }).body;
    expect(cal.name).toBe("Work");
    const ev = viaLocal("POST", "/api/v1/events", { calendarId: cal.id, title: "Standup", start: "2026-12-14T09:00", rrule: "FREQ=DAILY;COUNT=5", reminders: [10] }).body;
    const one = viaLocal("POST", "/api/v1/events", { calendarId: cal.id, title: "Dentist", location: "Main St", start: "2026-12-16T10:00" }).body;
    viaLocal("PATCH", `/api/v1/events/${ev.id}?scope=this&occurrence=2026-12-15T09:00:00.000Z`, { title: "Standup (late)", start: "2026-12-15T10:00" });
    viaLocal("DELETE", `/api/v1/events/${one.id}`);
    viaLocal("POST", `/api/v1/events/${one.id}/restore`);
    const b = viaLocal("POST", "/api/v1/birthdays", { name: "Alex", month: 12, day: 20, year: 1990 }).body;
    viaLocal("PATCH", `/api/v1/birthdays/${b.id}`, { notes: "Cake" });
    viaLocal("PATCH", "/api/v1/settings", { timezone: "Europe/London" });
    expect(viaLocal("POST", "/api/v1/import", { calendarId: cal.id, ics: "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:x1\r\nSUMMARY:Imported\r\nDTSTART:20261217T120000Z\r\nDTEND:20261217T130000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n" }).body.added).toBe(1);

    await same("/api/v1/settings");
    await same("/api/v1/calendars");
    await same(`/api/v1/calendars/${cal.id}`);
    await same("/api/v1/events?from=2026-12-14&to=2026-12-21");
    await same(`/api/v1/events?from=2026-12-14&to=2026-12-21&calendar=${cal.id},birthdays`);
    await same("/api/v1/events?q=dentist");
    await same(`/api/v1/events/${ev.id}`);
    await same(`/api/v1/events/${one.id}`);
    await same("/api/v1/freebusy?from=2026-12-14&to=2026-12-16&duration=60");
    await same("/api/v1/birthdays");
    await same("/api/v1/birthdays?q=ale");
    await same(`/api/v1/birthdays/${b.id}`);
    await same("/api/v1/reminders?from=2026-12-14&to=2026-12-20");
    await same("/api/v1/export.ics");
    await same(`/api/v1/export.ics?calendar=${cal.id}`);
    const hist = (await same("/api/v1/history?limit=20")) as { items: { id: string }[] };
    await same("/api/v1/changes?since=0");

    // Errors match too.
    await same("/api/v1/events/nope");
    await same("/api/v1/events?from=2026-12-21&to=2026-12-14");
    await same("/api/v1/birthdays/nope");

    // Undo from history, then compare again.
    viaLocal("POST", `/api/v1/history/${hist.items[0].id}/revert`);
    await same("/api/v1/events?from=2026-12-14&to=2026-12-21");
    viaLocal("DELETE", `/api/v1/birthdays/${b.id}`);
    viaLocal("POST", `/api/v1/birthdays/${b.id}/restore`);
    viaLocal("DELETE", `/api/v1/calendars/${cal.id}`);
    await same("/api/v1/calendars");
    await same("/api/v1/events?from=2026-12-14&to=2026-12-21");
  });

  it("refuses unknown routes and methods", () => {
    expect(viaLocal("GET", "/api/v1/nope").status).toBe(404);
    expect(viaLocal("PUT", "/api/v1/calendars").status).toBe(405);
  });
});
