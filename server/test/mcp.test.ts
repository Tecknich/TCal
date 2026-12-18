import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { openDb } from "../src/db.js";
import { buildApp } from "../src/http/app.js";
import { setDefaultZone } from "../src/core/settings.js";
import { createSession, createToken } from "../src/core/auth.js";
import { listHistory } from "../src/core/history.js";

let app: FastifyInstance;
let db: ReturnType<typeof openDb>;
let base: string;
const clients: Client[] = [];

beforeEach(async () => {
  db = openDb(":memory:");
  setDefaultZone(db, "Europe/London");
  app = await buildApp({ db });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address() as { port: number };
  base = `http://127.0.0.1:${addr.port}`;
});

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close();
  await app.close();
});

async function connect(token: string) {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  clients.push(client);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text: string }[] };
  const text = r.content[0].text;
  if (r.isError) return { error: text };
  return JSON.parse(text);
}

describe("MCP endpoint", () => {
  it("refuses requests without a valid bearer token, and cookies", async () => {
    const body = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    expect((await fetch(`${base}/mcp`, { method: "POST", headers, body: JSON.stringify(body) })).status).toBe(401);
    expect((await fetch(`${base}/mcp`, { method: "POST", headers: { ...headers, authorization: "Bearer tcal_nope" }, body: JSON.stringify(body) })).status).toBe(401);
    const s = createSession(db);
    expect((await fetch(`${base}/mcp`, { method: "POST", headers: { ...headers, cookie: `tcal_session=${s.token}` }, body: JSON.stringify(body) })).status).toBe(401);
    const { token } = createToken(db, "Claude", "read-write");
    expect((await fetch(`${base}/mcp`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(405);
  });

  it("rate limits repeated bad tokens", async () => {
    let last = 0;
    for (let i = 0; i < 22; i++) last = (await fetch(`${base}/mcp`, { method: "POST", headers: { authorization: `Bearer bad${i}` } })).status;
    expect(last).toBe(429);
    // A good token still works from the same address.
    const { token } = createToken(db, "Claude", "read");
    await connect(token);
  });

  it("read-only tokens see only read tools", async () => {
    const { token } = createToken(db, "Claude read", "read");
    const c = await connect(token);
    const names = (await c.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(["find_free_time", "get_event", "list_birthdays", "list_calendars", "list_events", "search_events"]);
    const r = (await c.callTool({ name: "create_event", arguments: { calendarId: "x", title: "y", start: "2026-12-18" } })) as { isError?: boolean };
    expect(r.isError).toBe(true);
  });

  it("creates, lists, searches, updates and deletes events, recorded as the token", async () => {
    const { token } = createToken(db, "Claude", "read-write");
    const c = await connect(token);
    expect((await c.listTools()).tools).toHaveLength(14);
    const cals = await call(c, "list_calendars");
    expect(cals.timezone).toBe("Europe/London");
    expect(cals.access).toBe("read-write");
    const cal = cals.calendars.find((x: { id: string }) => x.id !== "birthdays").id;

    const ev = await call(c, "create_event", { calendarId: cal, title: "Dentist", start: "2026-12-18T09:30", end: "2026-12-18T10:15", location: "High St" });
    expect(ev.when).toBe("Fri 2026-12-18 09:30–10:15 (Europe/London)");
    expect(ev.start).toBe("2026-12-18T09:30:00+00:00");

    const list = await call(c, "list_events", { from: "2026-12-18", to: "2026-12-18" });
    expect(list.items.map((i: { title: string }) => i.title)).toEqual(["Dentist"]);

    const found = await call(c, "search_events", { query: "dentist" });
    expect(found.total).toBe(1);

    const moved = await call(c, "update_event", { id: ev.id, start: "2026-12-18T14:00", end: "2026-12-18T15:00" });
    expect(moved.when).toBe("Fri 2026-12-18 14:00–15:00 (Europe/London)");
    expect(moved.lastChangedBy).toBe("token:Claude");

    const free = await call(c, "find_free_time", { from: "2026-12-18", to: "2026-12-18", durationMinutes: 60, dayStart: "09:00", dayEnd: "17:00" });
    expect(free.slots.map((s: { when: string }) => s.when)).toEqual(["Fri 2026-12-18 09:00–14:00 (Europe/London)", "Fri 2026-12-18 15:00–17:00 (Europe/London)"]);

    expect((await call(c, "delete_event", { id: ev.id })).ok).toBe(true);
    expect((await call(c, "list_events", { from: "2026-12-18", to: "2026-12-18" })).items).toEqual([]);
    expect((await call(c, "restore_event", { id: ev.id })).title).toBe("Dentist");

    expect(listHistory(db, 10).every((h) => h.client === "token:Claude")).toBe(true);
    expect((await call(c, "get_event", { id: "nope" })).error).toMatch(/not_found/);
  });

  it("handles one occurrence of a repeating event", async () => {
    const { token } = createToken(db, "Claude", "read-write");
    const c = await connect(token);
    const cal = (await call(c, "list_calendars")).calendars[0].id;
    await call(c, "create_event", { calendarId: cal, title: "Standup", start: "2026-12-14T09:00", end: "2026-12-14T09:15", rrule: "FREQ=DAILY;COUNT=5" });
    const week = await call(c, "list_events", { from: "2026-12-14", to: "2026-12-18" });
    expect(week.items).toHaveLength(5);
    const wed = week.items[2];
    expect(wed.when).toMatch(/^Wed 2026-12-16 09:00/);
    await call(c, "update_event", { id: wed.id, scope: "this", title: "Standup (long)", end: "2026-12-16T10:00" });
    await call(c, "delete_event", { id: week.items[4].id, scope: "this" });
    const after = await call(c, "list_events", { from: "2026-12-14", to: "2026-12-18" });
    expect(after.items.map((i: { title: string }) => i.title)).toEqual(["Standup", "Standup", "Standup (long)", "Standup"]);
  });

  it("manages birthdays, which also show on the calendar", async () => {
    const { token } = createToken(db, "Claude", "read-write");
    const c = await connect(token);
    const b = await call(c, "add_birthday", { name: "Ada", month: 12, day: 10, year: 1990, reminder: { daysBefore: 1, time: "08:00" } });
    expect(b.reminder).toBe("1 day(s) before at 08:00");
    const list = await call(c, "list_birthdays");
    expect(list.items[0].name).toBe("Ada");
    const ev = await call(c, "list_events", { from: "2027-12-01", to: "2027-12-31", calendarIds: ["birthdays"] });
    expect(ev.items[0].when).toBe("Fri 2027-12-10 (all day)");
    expect((await call(c, "update_birthday", { id: b.id, day: 11 })).day).toBe(11);
    await call(c, "delete_birthday", { id: b.id });
    expect((await call(c, "list_birthdays")).items).toEqual([]);
    expect((await call(c, "restore_birthday", { id: b.id })).name).toBe("Ada");
  });

  it("shows US holidays from the built-in holidays calendar", async () => {
    const { token } = createToken(db, "Claude", "read");
    const c = await connect(token);
    const cals = await call(c, "list_calendars");
    expect(cals.calendars.find((x: { id: string }) => x.id === "holidays")).toMatchObject({ name: "US Holidays", visible: true });
    const ev = await call(c, "list_events", { from: "2026-07-01", to: "2026-07-31", calendarIds: ["holidays"] });
    expect(ev.items).toEqual([
      expect.objectContaining({ title: "Independence Day (observed)", when: "Fri 2026-07-03 (all day)", holidayType: "US federal holiday" }),
      expect.objectContaining({ title: "Independence Day", when: "Sat 2026-07-04 (all day)", calendarId: "holidays" }),
    ]);
    expect((await call(c, "search_events", { query: "thanksgiving", from: "2026-01-01", to: "2026-12-31" })).items[0].start).toBe("2026-11-26");
  });
});
