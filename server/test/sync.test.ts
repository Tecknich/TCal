// Two-way sync: a "phone" database (same schema and core code) syncing with
// the server over POST /api/v1/sync.
import type { FastifyInstance } from "fastify";
import { beforeEach, describe, expect, it } from "vitest";
import { setupCode } from "../src/core/auth.js";
import { handleDataRequest } from "../src/core/dataApi.js";
import { setDefaultZone } from "../src/core/settings.js";
import { runChange } from "../src/core/store.js";
import { type SyncRequest, type SyncResponse, clientSync } from "../src/core/sync.js";
import { openDb } from "../src/db.js";
import { buildApp } from "../src/http/app.js";

let app: FastifyInstance;
let server: ReturnType<typeof openDb>;
let token: string;

beforeEach(async () => {
  server = openDb(":memory:");
  setDefaultZone(server, "Europe/London");
  app = await buildApp({ db: server });
  const s = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { password: "correct horse battery", setupCode: setupCode(server)!, mode: "token", deviceName: "iPhone" } });
  token = s.json().token;
});

const newPhone = () => openDb(":memory:");

async function sync(phone: ReturnType<typeof openDb>) {
  return clientSync(
    phone,
    async (req: SyncRequest) => {
      const r = await app.inject({ method: "POST", url: "/api/v1/sync", headers: { authorization: `Bearer ${token}` }, payload: req as object });
      if (r.statusCode !== 200) throw new Error(r.body);
      return r.json() as SyncResponse;
    },
    (client, action, fn) => runChange(phone, client, action, fn),
  );
}

const api = (db: ReturnType<typeof openDb>, method: string, url: string, body?: unknown, client = "test") => {
  const u = new URL(url, "http://x");
  return handleDataRequest(db, { method, path: u.pathname, query: Object.fromEntries(u.searchParams), body, client }) as never;
};
const titles = (db: ReturnType<typeof openDb>) =>
  (api(db, "GET", "/events?from=2026-12-14&to=2026-12-21") as { items: { title: string; kind: string }[] }).items
    .filter((o) => o.kind === "event")
    .map((o) => o.title)
    .sort();

describe("sync", () => {
  it("copies the server to a new phone, then sends changes both ways", async () => {
    const personal = (api(server, "GET", "/calendars") as { items: { id: string; builtin: boolean }[] }).items.find((c) => !c.builtin)!;
    api(server, "POST", "/events", { calendarId: personal.id, title: "Server event", start: "2026-12-15T10:00", rrule: "FREQ=DAILY;COUNT=3" });
    api(server, "POST", "/birthdays", { name: "Alex", month: 12, day: 23, year: null });

    const phone = newPhone();
    const first = await sync(phone);
    expect(first.pulled).toBeGreaterThan(0);
    expect(titles(phone)).toEqual(["Server event", "Server event", "Server event"]);
    expect((api(phone, "GET", "/settings") as { timezone: string }).timezone).toBe("Europe/London");

    // Phone edits offline, server edits too; then they meet.
    const ev = (api(phone, "GET", "/events?q=Server") as { items: { eventId: string }[] }).items[0].eventId;
    api(phone, "PATCH", `/events/${ev}?scope=this&occurrence=2026-12-16T10:00:00.000Z`, { title: "Moved on phone", start: "2026-12-16T11:00" }, "device:iPhone");
    api(phone, "POST", "/events", { calendarId: personal.id, title: "Phone event", start: "2026-12-17T09:00" }, "device:iPhone");
    api(server, "POST", "/events", { calendarId: personal.id, title: "Web event", start: "2026-12-18T09:00" });
    const r = await sync(phone);
    expect(r.pushed).toBeGreaterThanOrEqual(2); // at least the override and the new event
    expect(titles(server)).toEqual(["Moved on phone", "Phone event", "Server event", "Server event", "Web event"]);
    expect(titles(phone)).toEqual(titles(server));

    // Nothing new: nothing moves.
    expect(await sync(phone)).toEqual({ pushed: 0, pulled: 0, skipped: 0 });

    // A second phone sees everything.
    const phone2 = newPhone();
    await sync(phone2);
    expect(titles(phone2)).toEqual(titles(server));

    // Deletes travel too, and so do restores.
    api(phone2, "DELETE", `/events/${ev}`, undefined, "device:iPhone2");
    await sync(phone2);
    await sync(phone);
    expect(titles(phone)).toEqual(["Phone event", "Web event"]);
    api(server, "POST", `/events/${ev}/restore`);
    await sync(phone);
    expect(titles(phone)).toContain("Moved on phone");
  });

  it("keeps the newer change when both sides edit the same event", async () => {
    const personal = (api(server, "GET", "/calendars") as { items: { id: string; builtin: boolean }[] }).items.find((c) => !c.builtin)!;
    const e = api(server, "POST", "/events", { calendarId: personal.id, title: "Original", start: "2026-12-15T10:00" }) as { id: string };
    const phone = newPhone();
    await sync(phone);

    api(phone, "PATCH", `/events/${e.id}`, { title: "Phone edit (older)" }, "device:iPhone");
    await new Promise((r) => setTimeout(r, 5));
    api(server, "PATCH", `/events/${e.id}`, { title: "Web edit (newer)" });
    const r = await sync(phone);
    expect(r.skipped).toBe(1);
    expect(titles(server)).toEqual(["Web edit (newer)"]);
    expect(titles(phone)).toEqual(["Web edit (newer)"]);
    // The phone's version is still in its history.
    const hist = (api(phone, "GET", "/history") as { items: { summary: string }[] }).items.map((h) => h.summary);
    expect(hist.some((s) => s.includes("Phone edit (older)") || s.startsWith("update event"))).toBe(true);

    await new Promise((r) => setTimeout(r, 5));
    api(phone, "PATCH", `/events/${e.id}`, { title: "Phone edit (newest)" }, "device:iPhone");
    await sync(phone);
    expect(titles(server)).toEqual(["Phone edit (newest)"]);
  });

  it("syncs settings changed on the phone, and refuses bad rows", async () => {
    const phone = newPhone();
    await sync(phone);
    setDefaultZone(phone, "America/New_York");
    await sync(phone);
    expect((api(server, "GET", "/settings") as { timezone: string }).timezone).toBe("America/New_York");

    const bad = await app.inject({
      method: "POST",
      url: "/api/v1/sync",
      headers: { authorization: `Bearer ${token}` },
      payload: { since: 0, changes: [{ entity: "event", id: "x", row: { id: "x", "title) VALUES (1); DROP TABLE events; --": 1 }, changedAt: new Date().toISOString() }] },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.message).toMatch(/no column/);
    const other = await app.inject({ method: "POST", url: "/api/v1/sync", headers: { authorization: `Bearer ${token}` }, payload: { since: 0, changes: [{ entity: "api_token", id: "x", row: null, changedAt: new Date().toISOString() }] } });
    expect(other.statusCode).toBe(400);
  });
});
