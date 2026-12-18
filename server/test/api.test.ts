import { beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { openDb } from "../src/db.js";
import { addressList, buildApp } from "../src/http/app.js";
import { setDefaultZone } from "../src/core/settings.js";
import { setupCode } from "../src/core/auth.js";
import { Secret, TOTP } from "otpauth";

let app: FastifyInstance;
let cookie: string;
let db: ReturnType<typeof openDb>;

async function call(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await app.inject({
    method: method as "GET",
    url,
    headers: { ...(cookie ? { cookie } : {}), ...headers },
    ...(body === undefined ? {} : typeof body === "string" ? { payload: body } : { payload: body as object }),
  });
  return { status: res.statusCode, body: res.headers["content-type"]?.toString().includes("json") ? res.json() : res.body, res };
}

beforeEach(async () => {
  db = openDb(":memory:");
  setDefaultZone(db, "Europe/London");
  app = await buildApp({ db });
  cookie = "";
  expect((await call("POST", "/api/v1/auth/setup", { password: "correct horse battery", setupCode: "000000000000" })).status).toBe(403);
  const s = await call("POST", "/api/v1/auth/setup", { password: "correct horse battery", setupCode: setupCode(db)! });
  expect(s.status).toBe(200);
  cookie = `tcal_session=${s.res.cookies.find((c) => c.name === "tcal_session")!.value}`;
});

describe("auth", () => {
  it("requires sign-in, and setup only works once", async () => {
    const saved = cookie;
    cookie = "";
    expect((await call("GET", "/api/v1/calendars")).status).toBe(401);
    expect((await call("GET", "/health")).status).toBe(200);
    expect((await call("GET", "/api/v1/auth/status")).body).toEqual({ setupRequired: false, authenticated: false });
    expect((await call("POST", "/api/v1/auth/setup", { password: "another password", setupCode: "x" })).status).toBe(409);
    expect((await call("POST", "/api/v1/auth/login", { password: "wrong password!" })).status).toBe(401);
    const t = await call("POST", "/api/v1/auth/login", { password: "correct horse battery", mode: "token", deviceName: "My iPhone" });
    expect(t.body.token).toMatch(/^tcal_/);
    const r = await call("GET", "/api/v1/calendars", undefined, { authorization: `Bearer ${t.body.token}` });
    expect(r.status).toBe(200);
    cookie = saved;
  });

  it("cannot be bypassed with encoded or odd paths", async () => {
    const saved = cookie;
    cookie = "";
    for (const url of ["/api/v1/birthdays", "/%61pi/v1/birthdays", "/api/v1/%62irthdays", "/API/v1/birthdays", "//api/v1/birthdays", "/api/v1/birthdays/", "/api/v1/calendars?x=/health", "/api/v1/./birthdays"]) {
      const r = await call("GET", url);
      expect([401, 404], url).toContain(r.status);
    }
    expect((await call("POST", "/%61pi/v1/birthdays", { name: "A", month: 1, day: 1 })).status).toBe(401);
    expect((await call("PATCH", "/%61pi/v1/settings", { timezone: "UTC" })).status).toBe(401);
    cookie = saved;
  });

  it("refuses cross-site writes with the session cookie", async () => {
    const r = await call("POST", "/api/v1/birthdays", { name: "A", month: 1, day: 1 }, { origin: "https://evil.example" });
    expect(r.status).toBe(403);
    const ok = await call("POST", "/api/v1/birthdays", { name: "A", month: 1, day: 1 }, { origin: "http://localhost:80" });
    expect(ok.status).toBe(200);
  });

  it("read-only tokens cannot write or manage tokens", async () => {
    const t = (await call("POST", "/api/v1/tokens", { name: "Claude (read)", scope: "read" })).body;
    const h = { authorization: `Bearer ${t.token}` };
    const saved = cookie;
    cookie = "";
    expect((await call("GET", "/api/v1/birthdays", undefined, h)).status).toBe(200);
    expect((await call("POST", "/api/v1/birthdays", { name: "A", month: 1, day: 1 }, h)).status).toBe(403);
    expect((await call("GET", "/api/v1/tokens", undefined, h)).status).toBe(403);
    cookie = saved;
    expect((await call("GET", "/api/v1/tokens")).body.items.map((x: { name: string }) => x.name)).toEqual(["Claude (read)"]);
    await call("DELETE", `/api/v1/tokens/${t.info.id}`);
    cookie = "";
    expect((await call("GET", "/api/v1/birthdays", undefined, h)).status).toBe(401);
    cookie = saved;
  });
});

describe("events and birthdays over HTTP", () => {
  it("creates, lists, edits one occurrence, and records the client", async () => {
    const cals = (await call("GET", "/api/v1/calendars")).body.items;
    expect(cals.map((c: { name: string }) => c.name)).toEqual(["Personal", "Birthdays", "US Holidays"]);
    const cal = cals[0].id;
    const ev = await call("POST", "/api/v1/events", { calendarId: cal, title: "Yoga", start: "2026-01-05T19:00", rrule: "FREQ=WEEKLY;COUNT=3", reminders: [30] });
    expect(ev.status).toBe(200);
    await call("POST", "/api/v1/birthdays", { name: "Mia", month: 1, day: 13, year: 2015 });
    const list = (await call("GET", "/api/v1/events?from=2026-01-01&to=2026-02-01")).body.items;
    expect(list.map((o: { title: string }) => o.title)).toEqual(["New Year's Day", "Yoga", "Yoga", "Mia's birthday (11)", "Martin Luther King Jr. Day", "Yoga"]);
    const second = list[2];
    const p = await call("PATCH", `/api/v1/events/${encodeURIComponent(second.id)}?scope=this`, { title: "Yoga (cancelled class?)" });
    expect(p.status).toBe(200);
    expect(p.body.lastChangedBy).toBe("web");
    const only = (await call("GET", "/api/v1/events?from=2026-01-01&to=2026-02-01&calendar=" + cal)).body.items;
    expect(only.map((o: { title: string }) => o.title)).toEqual(["Yoga", "Yoga (cancelled class?)", "Yoga"]);
    const bdays = (await call("GET", "/api/v1/events?from=2026-01-01&to=2026-02-01&calendar=birthdays")).body.items;
    expect(bdays).toHaveLength(1);
    expect(bdays[0]).toMatchObject({ kind: "birthday", age: 11, start: "2026-01-13" });
  });

  it("searches without a date range (a year back, two years ahead)", async () => {
    const cal = (await call("GET", "/api/v1/calendars")).body.items[0].id;
    const soon = new Date(Date.now() + 20 * 86400_000).toISOString();
    const later = new Date(Date.now() + 600 * 86400_000).toISOString();
    await call("POST", "/api/v1/events", { calendarId: cal, title: "Lunch", notes: "bring the zebra book", start: soon });
    await call("POST", "/api/v1/events", { calendarId: cal, title: "Zebra talk", start: later });
    const r = await call("GET", "/api/v1/events?q=zebra");
    expect(r.status).toBe(200);
    expect(r.body.items.map((o: { title: string }) => o.title)).toEqual(["Lunch", "Zebra talk"]);
    // An explicit range is still limited.
    expect((await call("GET", "/api/v1/events?from=2026-01-01&to=2028-01-01")).status).toBe(400);
  });

  it("returns clear 400s and 404s", async () => {
    const bad = await call("POST", "/api/v1/events", { calendarId: "nope", title: "x", start: "2026-01-01T10:00" });
    expect(bad.status).toBe(404);
    expect(bad.body.error.message).toBe("calendar not found");
    const v = await call("POST", "/api/v1/birthdays", { name: "x", month: 13, day: 1 });
    expect(v.status).toBe(400);
    expect((await call("GET", "/api/v1/events")).status).toBe(400);
  });

  it("finds free time, lists reminders, exports and imports, and reverts from history", async () => {
    const cal = (await call("GET", "/api/v1/calendars")).body.items[0].id;
    await call("POST", "/api/v1/events", { calendarId: cal, title: "Busy", start: "2026-01-05T08:00", end: "2026-01-05T19:00", reminders: [15] });
    const free = (await call("GET", "/api/v1/freebusy?from=2026-01-05&to=2026-01-06&duration=30")).body.items;
    expect(free).toEqual([expect.objectContaining({ startLocal: "2026-01-05T19:00:00+00:00", minutes: 60 })]);
    const rem = (await call("GET", "/api/v1/reminders?from=2026-01-01&to=2026-01-31")).body.items;
    expect(rem).toEqual([expect.objectContaining({ fireAt: "2026-01-05T07:45:00.000Z", title: "Busy" })]);

    const ics = await call("GET", "/api/v1/export.ics");
    expect(ics.res.headers["content-type"]).toContain("text/calendar");
    const other = (await call("POST", "/api/v1/calendars", { name: "Copy", color: "#ff0000" })).body;
    const imp = await call("POST", `/api/v1/import?calendarId=${other.id}`, ics.body, { "content-type": "text/calendar" });
    expect(imp.body).toMatchObject({ added: 1, updated: 0 });

    const hist = (await call("GET", "/api/v1/history")).body.items;
    expect(hist[0].action).toBe("import");
    expect((await call("POST", `/api/v1/history/${hist[0].id}/revert`)).status).toBe(200);
    expect((await call("GET", `/api/v1/events?from=2026-01-05&to=2026-01-06&calendar=${other.id}`)).body.items).toHaveLength(0);

    const ch = (await call("GET", "/api/v1/changes?since=0")).body;
    expect(ch.cursor).toBeGreaterThan(0);
    expect(ch.calendars).toContain(other.id);
  });

  it("serves an OpenAPI document", async () => {
    const doc = (await call("GET", "/api/v1/openapi.json")).body;
    expect(doc.openapi).toMatch(/^3/);
    expect(Object.keys(doc.paths)).toEqual(expect.arrayContaining(["/api/v1/events", "/api/v1/birthdays", "/api/v1/freebusy"]));
  });
});

describe("two-step sign-in", () => {
  const totpCode = (secret: string, offset = 0) =>
    new TOTP({ secret: Secret.fromBase32(secret), digits: 6, period: 30 }).generate({ timestamp: Date.now() + offset * 30_000 });

  it("enrols an authenticator app, then requires a code at sign-in", async () => {
    const { secret, uri } = (await call("POST", "/api/v1/auth/mfa/totp/setup", { password: "correct horse battery" })).body;
    expect(uri).toMatch(/^otpauth:\/\/totp\/TCal:calendar\?/);
    expect((await call("POST", "/api/v1/auth/mfa/totp/confirm", { code: "123456" })).status).toBe(400);
    const conf = await call("POST", "/api/v1/auth/mfa/totp/confirm", { code: totpCode(secret) });
    expect(conf.body.recoveryCodes).toHaveLength(10);
    expect((await call("GET", "/api/v1/auth/mfa")).body).toMatchObject({ enabled: true, totp: true, recoveryCodesLeft: 10 });

    cookie = "";
    const step1 = await call("POST", "/api/v1/auth/login", { password: "correct horse battery" });
    expect(step1.body).toMatchObject({ ok: false, mfaRequired: true, methods: ["totp", "recovery"] });
    expect(step1.res.cookies).toHaveLength(0);
    expect((await call("POST", "/api/v1/auth/login/mfa", { mfaToken: step1.body.mfaToken, code: "000000" })).status).toBe(401);
    // A code already used at enrolment is refused (no replay); the next one works.
    expect((await call("POST", "/api/v1/auth/login/mfa", { mfaToken: step1.body.mfaToken, code: totpCode(secret) })).status).toBe(401);
    const ok = await call("POST", "/api/v1/auth/login/mfa", { mfaToken: step1.body.mfaToken, code: totpCode(secret, 1) });
    expect(ok.status).toBe(200);
    expect(ok.res.cookies.find((c) => c.name === "tcal_session")).toBeTruthy();
    // The step can't be reused.
    expect((await call("POST", "/api/v1/auth/login/mfa", { mfaToken: step1.body.mfaToken, code: totpCode(secret, 1) })).status).toBe(401);

    // Recovery code, once, and for the iPhone token flow.
    const step2 = await call("POST", "/api/v1/auth/login", { password: "correct horse battery", mode: "token" });
    const rc = conf.body.recoveryCodes[0];
    const t = await call("POST", "/api/v1/auth/login/mfa", { mfaToken: step2.body.mfaToken, recoveryCode: rc.toUpperCase() });
    expect(t.body.token).toMatch(/^tcal_/);
    const step3 = await call("POST", "/api/v1/auth/login", { password: "correct horse battery" });
    expect((await call("POST", "/api/v1/auth/login/mfa", { mfaToken: step3.body.mfaToken, recoveryCode: rc })).status).toBe(401);
  });

  it("locks the step after repeated wrong codes", async () => {
    const { secret } = (await call("POST", "/api/v1/auth/mfa/totp/setup", { password: "correct horse battery" })).body;
    await call("POST", "/api/v1/auth/mfa/totp/confirm", { code: totpCode(secret) });
    cookie = "";
    const s1 = await call("POST", "/api/v1/auth/login", { password: "correct horse battery" });
    for (let i = 0; i < 5; i++) await call("POST", "/api/v1/auth/login/mfa", { mfaToken: s1.body.mfaToken, code: "000000" });
    expect((await call("POST", "/api/v1/auth/login/mfa", { mfaToken: s1.body.mfaToken, code: totpCode(secret, 1) })).body.error.message).toMatch(/expired/);
  });

  it("needs the password to turn the authenticator off", async () => {
    const { secret } = (await call("POST", "/api/v1/auth/mfa/totp/setup", { password: "correct horse battery" })).body;
    await call("POST", "/api/v1/auth/mfa/totp/confirm", { code: totpCode(secret) });
    expect((await call("POST", "/api/v1/auth/mfa/totp/disable", { password: "nope nope nope" })).status).toBe(403);
    expect((await call("POST", "/api/v1/auth/mfa/totp/disable", { password: "correct horse battery" })).status).toBe(200);
    expect((await call("GET", "/api/v1/auth/mfa")).body.enabled).toBe(false);
  });

  it("needs the password to add a second factor, and won't silently replace the authenticator", async () => {
    expect((await call("POST", "/api/v1/auth/mfa/totp/setup", { password: "wrong password!!" })).status).toBe(403);
    expect((await call("POST", "/api/v1/auth/passkeys/register/options", { password: "wrong password!!" })).status).toBe(403);
    expect((await call("POST", "/api/v1/auth/passkeys/register/options", {})).status).toBe(400);
    const { secret } = (await call("POST", "/api/v1/auth/mfa/totp/setup", { password: "correct horse battery" })).body;
    await call("POST", "/api/v1/auth/mfa/totp/confirm", { code: totpCode(secret) });
    const again = await call("POST", "/api/v1/auth/mfa/totp/setup", { password: "correct horse battery" });
    expect(again.status).toBe(400);
    expect(again.body.error.message).toMatch(/turn it off first/);
    expect((await call("POST", "/api/v1/auth/mfa/totp/confirm", { code: totpCode(secret, 1) })).status).toBe(400);
  });

  it("issues passkey options and rejects a forged passkey", async () => {
    const reg = (await call("POST", "/api/v1/auth/passkeys/register/options", { password: "correct horse battery" }, { host: "calendar.example.com" })).body;
    expect(reg.options).toMatchObject({ rp: { id: "calendar.example.com" }, authenticatorSelection: { userVerification: "required" } });
    const bad = await call("POST", "/api/v1/auth/passkeys/register/verify", {
      challengeId: reg.challengeId,
      name: "Laptop",
      response: { id: "x", rawId: "x", type: "public-key", response: { clientDataJSON: "e30", attestationObject: "oA" }, clientExtensionResults: {} },
    });
    expect(bad.status).toBe(400);
    expect((await call("POST", "/api/v1/auth/passkey/options")).status).toBe(400); // none registered
  });

  it("only allows API tokens to use the calendar, not change sign-in settings", async () => {
    const t = (await call("POST", "/api/v1/tokens", { name: "Claude", scope: "read-write" })).body.token;
    cookie = "";
    expect((await call("POST", "/api/v1/auth/mfa/totp/setup", { password: "correct horse battery" }, { authorization: `Bearer ${t}` })).status).toBe(403);
  });
});

describe("behind a reverse proxy", () => {
  it("rejects a malformed address list", () => {
    expect(() => addressList(["calendar.local"])).toThrow(/not an IP/);
  });

  it("trusts forwarded headers only from configured proxies", async () => {
    const d2 = openDb(":memory:");
    const a = await buildApp({ db: d2, trustedProxies: ["192.168.1.5"] });
    a.get("/api/v1/_whoami", { config: { public: true } }, async (req) => ({ ip: req.ip, protocol: req.protocol }));
    const fwd = { "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": "https" };
    const viaPi = await a.inject({ url: "/api/v1/_whoami", remoteAddress: "192.168.1.5", headers: fwd });
    expect(viaPi.json()).toEqual({ ip: "203.0.113.9", protocol: "https" });
    const other = await a.inject({ url: "/api/v1/_whoami", remoteAddress: "192.168.1.50", headers: fwd });
    expect(other.json()).toEqual({ ip: "192.168.1.50", protocol: "http" });
  });

  it("can refuse every client but the proxy", async () => {
    const a = await buildApp({ db: openDb(":memory:"), trustedProxies: ["192.168.1.5"], allowOnly: ["192.168.1.5"] });
    expect((await a.inject({ url: "/health", remoteAddress: "192.168.1.5" })).statusCode).toBe(200);
    expect((await a.inject({ url: "/health", remoteAddress: "127.0.0.1" })).statusCode).toBe(200);
    expect((await a.inject({ url: "/health", remoteAddress: "192.168.1.50" })).statusCode).toBe(403);
    expect((await a.inject({ url: "/api/v1/auth/status", remoteAddress: "::ffff:192.168.1.50" })).statusCode).toBe(403);
  });

  it("accepts CIDR ranges for proxies and allowed clients", async () => {
    const a = await buildApp({ db: openDb(":memory:"), trustedProxies: ["172.30.80.0/28"], allowOnly: ["172.30.80.0/28", "fd00::/8"] });
    a.get("/api/v1/_whoami", { config: { public: true } }, async (req) => ({ ip: req.ip, protocol: req.protocol }));
    const fwd = { "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": "https" };
    expect((await a.inject({ url: "/api/v1/_whoami", remoteAddress: "172.30.80.10", headers: fwd })).json()).toEqual({ ip: "203.0.113.9", protocol: "https" });
    expect((await a.inject({ url: "/health", remoteAddress: "::ffff:172.30.80.11" })).statusCode).toBe(200);
    expect((await a.inject({ url: "/health", remoteAddress: "fd12::5" })).statusCode).toBe(200);
    expect((await a.inject({ url: "/health", remoteAddress: "172.30.80.200" })).statusCode).toBe(403);
    expect((await a.inject({ url: "/health", remoteAddress: "10.0.0.1" })).statusCode).toBe(403);
  });
});

describe("null values", () => {
  it("keeps a birthday's unknown year as null (not 0)", async () => {
    const r = await call("POST", "/api/v1/birthdays", { name: "Grandma", month: 1, day: 4, year: null });
    expect(r.status).toBe(200);
    expect(r.body.year).toBeNull();
    const e = await call("POST", "/api/v1/events", { calendarId: (await call("GET", "/api/v1/calendars")).body.items[0].id, title: "x", start: "2026-12-15T10:00", rrule: null });
    expect(e.status).toBe(200);
    expect(e.body.rrule).toBeNull();
  });
});

describe("pairing a phone", () => {
  it("trades a one-time code from a signed-in browser for a device token", async () => {
    const p = await call("POST", "/api/v1/pairing");
    expect(p.status).toBe(200);
    expect(p.body.code).toMatch(/^[A-Z2-9]{5}-[A-Z2-9]{5}$/);
    const saved = cookie;
    cookie = "";
    expect((await call("POST", "/api/v1/pairing")).status).toBe(401);
    const r = await call("POST", "/api/v1/auth/pair", { code: p.body.code.toLowerCase().replace("-", " "), deviceName: "Sam's iPhone" });
    expect(r.status).toBe(200);
    const calendars = await call("GET", "/api/v1/calendars", undefined, { authorization: `Bearer ${r.body.token}` });
    expect(calendars.status).toBe(200);
    // Used up.
    expect((await call("POST", "/api/v1/auth/pair", { code: p.body.code })).status).toBe(401);
    cookie = saved;
    const tokens = (await call("GET", "/api/v1/tokens")).body.items;
    expect(tokens.some((t: { kind: string; name: string }) => t.kind === "device" && t.name === "Sam's iPhone")).toBe(true);
  });

  it("refuses a pairing code from an API token", async () => {
    const t = (await call("POST", "/api/v1/tokens", { name: "bot", scope: "read-write" })).body.token;
    cookie = "";
    expect((await call("POST", "/api/v1/pairing", undefined, { authorization: `Bearer ${t}` })).status).toBe(403);
  });
});
