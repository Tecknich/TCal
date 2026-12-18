import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import { type Static, Type } from "@sinclair/typebox";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { BlockList, isIP } from "node:net";
import type { DB } from "../db.js";
import {
  changePassword,
  checkPassword,
  createSession,
  createToken,
  endSession,
  isSetUp,
  listTokens,
  type Principal,
  revokeToken,
  sessionPrincipal,
  setupCode,
  setupPassword,
  tokenPrincipal,
  createPairingCode,
  redeemPairingCode,
} from "../core/auth.js";
import {
  createBirthday,
  deleteBirthday,
  getBirthday,
  listBirthdays,
  restoreBirthday,
  updateBirthday,
} from "../core/birthdays.js";
import {
  BIRTHDAYS_CALENDAR_ID,
  BUILTIN_CALENDAR_IDS,
  HOLIDAYS_CALENDAR_ID,
  createCalendar,
  deleteCalendar,
  ensureDefaultCalendar,
  getCalendar,
  listCalendars,
  updateCalendar,
} from "../core/calendars.js";
import { listAgenda } from "../core/agenda.js";
import { AppError, badRequest } from "../core/errors.js";
import {
  createEvent,
  deleteEvent,
  getEvent,
  restoreEvent,
  splitOccurrenceId,
  updateEvent,
} from "../core/events.js";
import {
  beginMfa,
  completeMfa,
  confirmTotp,
  deletePasskey,
  disableTotp,
  mfaEnabled,
  mfaStatus,
  newRecoveryCodes,
  passkeyLogin,
  passkeyLoginOptions,
  passkeyRegistrationOptions,
  registerPasskey,
  relyingParty,
  renamePasskey,
  startTotp,
} from "../core/mfa.js";
import { findFreeTime } from "../core/freebusy.js";
import { changesSince, listHistory, revertChange } from "../core/history.js";
import { exportIcs, importIcs } from "../core/ical.js";
import { upcomingReminders } from "../core/reminders.js";
import { defaultZone, setDefaultZone } from "../core/settings.js";
import { runChange } from "../core/store.js";
import { type SyncRequest, serverSync } from "../core/sync.js";
import { parseBound } from "../core/time.js";
import { mcpRoutes } from "./mcp.js";
import { oauthRoutes, resourceMetadataUrl } from "./oauth.js";
import * as S from "./schemas.js";

export const SESSION_COOKIE = "tcal_session";
const MAX_RANGE_DAYS = 400;

declare module "fastify" {
  interface FastifyRequest {
    principal?: Principal;
  }
  interface FastifyInstance {
    db: DB;
  }
}

export interface AppOptions {
  db: DB;
  logger?: boolean;
  /** Extra origins allowed to call the API with a bearer token (the iPhone app is always allowed). */
  corsOrigins?: string[];
  /** Addresses or CIDR ranges of reverse proxies whose X-Forwarded-* headers are trusted (always includes localhost). */
  trustedProxies?: string[];
  /**
   * When set, only these addresses or CIDR ranges (plus localhost) may connect at all, e.g.
   * the reverse proxy, so the plain-HTTP port can't be used to go around it.
   */
  allowOnly?: string[];
  /** Mounts more routes (e.g. the MCP endpoint, the built web app) before the server starts. */
  plugins?: ((app: FastifyInstance) => Promise<void> | void)[];
}

/** Route config for the few routes that work without signing in. Everything else requires auth. */
const PUBLIC = { public: true } as const;

declare module "fastify" {
  interface FastifyContextConfig {
    public?: boolean;
    /** Bearer token required (no cookie); the route itself enforces read-only scope (MCP). */
    bearerOnly?: boolean;
  }
}

export function principalFor(db: DB, req: FastifyRequest): Principal | null {
  const auth = req.headers.authorization;
  if (auth?.startsWith("Bearer ")) return tokenPrincipal(db, auth.slice(7).trim());
  const c = req.cookies?.[SESSION_COOKIE];
  if (c) return sessionPrincipal(db, c);
  return null;
}

/**
 * A matcher for addresses and CIDR ranges ("192.168.1.5", "172.30.80.0/24",
 * "fd00::/8"). IPv4-mapped IPv6 addresses (::ffff:1.2.3.4) match their IPv4 form.
 */
export function addressList(entries: string[]): (address: string) => boolean {
  const list = new BlockList();
  for (const raw of entries) {
    const entry = raw.trim();
    if (!entry) continue;
    const [addr, bits] = entry.split("/");
    const family = isIP(addr);
    if (!family) throw new Error(`not an IP address or CIDR range: ${entry}`);
    const type = family === 6 ? "ipv6" : "ipv4";
    if (bits === undefined) list.addAddress(addr, type);
    else list.addSubnet(addr, Number(bits), type);
  }
  return (address) => {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    const a = mapped ? mapped[1] : address;
    const family = isIP(a);
    return family ? list.check(a, family === 6 ? "ipv6" : "ipv4") : false;
  };
}

export async function buildApp(opts: AppOptions): Promise<FastifyInstance> {
  const { db } = opts;
  ensureDefaultCalendar(db);
  const app = Fastify({
    logger: opts.logger ?? false,
    trustProxy: ["127.0.0.1", "::1", ...(opts.trustedProxies ?? [])],
    bodyLimit: 10 * 1024 * 1024,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: "array", allErrors: false } },
  });
  app.decorate("db", db);

  await app.register(cookie);
  await app.register(rateLimit, { global: false });
  await app.register(cors, {
    origin: ["capacitor://localhost", "ionic://localhost", ...(opts.corsOrigins ?? [])],
    credentials: false,
    methods: ["GET", "POST", "PATCH", "DELETE"],
  });
  await app.register(swagger, {
    openapi: {
      info: { title: "TCal API", version: "1", description: "Personal calendar. Times are UTC instants unless noted; all-day dates are YYYY-MM-DD with exclusive end." },
      components: {
        securitySchemes: {
          bearer: { type: "http", scheme: "bearer" },
          session: { type: "apiKey", in: "cookie", name: SESSION_COOKIE },
        },
      },
      security: [{ bearer: [] }, { session: [] }],
    },
  });

  app.addContentTypeParser(["text/calendar"], { parseAs: "string" }, (_req, body, done) => done(null, body));

  app.setErrorHandler((err: Error & { validation?: unknown; statusCode?: number; code?: string }, _req, reply) => {
    if (err instanceof AppError) return reply.status(err.status).send({ error: { code: err.code, message: err.message } });
    if (err.validation) return reply.status(400).send({ error: { code: "bad_request", message: err.message } });
    if (err.statusCode && err.statusCode < 500) {
      return reply.status(err.statusCode).send({ error: { code: err.code ?? "error", message: err.message } });
    }
    app.log.error(err);
    return reply.status(500).send({ error: { code: "internal", message: "internal error" } });
  });

  app.addHook("onSend", async (_req, reply) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "same-origin");
    reply.header("x-frame-options", "DENY");
  });

  if (opts.allowOnly?.length) {
    const allowed = addressList(["127.0.0.1", "::1", ...opts.allowOnly]);
    app.addHook("onRequest", async (req, reply) => {
      if (!allowed(req.socket.remoteAddress ?? "")) {
        return reply.status(403).send({ error: { code: "forbidden", message: "connect through the calendar's address" } });
      }
    });
  }

  const failedAuth = failureCounter(20, 15 * 60_000);
  app.addHook("onRequest", async (req, reply) => {
    // Decide by the matched route, never by the raw URL: the router decodes
    // the path (e.g. /%61pi/...), so string checks on req.url can be bypassed.
    if (req.method === "OPTIONS") return;
    if (!req.routeOptions.url) return; // no route: 404
    if (req.routeOptions.config.public) return;
    const bearerOnly = !!req.routeOptions.config.bearerOnly;
    const hasBearer = !!req.headers.authorization?.startsWith("Bearer ");
    const p = bearerOnly && !hasBearer ? null : principalFor(db, req);
    if (!p) {
      if (hasBearer && failedAuth.hit(req.ip)) {
        return reply.status(429).header("retry-after", "900").send({ error: { code: "rate_limited", message: "too many bad tokens; try again later" } });
      }
      // Points Claude at the OAuth sign-in (RFC 9728).
      if (bearerOnly) reply.header("www-authenticate", `Bearer resource_metadata="${resourceMetadataUrl(req)}"`);
      return reply.status(401).send({ error: { code: "unauthorized", message: bearerOnly ? "send a bearer token" : "sign in or send a bearer token" } });
    }
    if (p.scope === "read" && !bearerOnly && req.method !== "GET" && req.method !== "HEAD") {
      return reply.status(403).send({ error: { code: "forbidden", message: "this token is read-only" } });
    }
    // Cookie-authenticated writes must come from this site (SameSite=Lax is the first line).
    if (!req.headers.authorization && req.method !== "GET" && req.method !== "HEAD") {
      const origin = req.headers.origin;
      if (origin && origin !== "null") {
        let same = false;
        try {
          same = new URL(origin).host === new URL(`${req.protocol}://${req.host}`).host;
        } catch {}
        if (!same) return reply.status(403).send({ error: { code: "forbidden", message: "cross-site request refused" } });
      }
    }
    req.principal = p;
  });

  const client = (req: FastifyRequest) => req.principal!.client;
  const requireUser = (req: FastifyRequest) => {
    if (!req.principal?.user) throw new AppError(403, "forbidden", "only a signed-in user can do this, not an API token");
  };
  const range = (q: { from?: string; to?: string }, fallbackDays?: [number, number]) => {
    const tz = defaultZone(db);
    let from: Date, to: Date;
    if (q.from && q.to) {
      from = parseBound(q.from, tz, "from");
      to = parseBound(q.to, tz, "to");
    } else if (fallbackDays) {
      // The server's own default window (e.g. search: a year back, two ahead) isn't held to the caller's limit.
      from = new Date(Date.now() + fallbackDays[0] * 86400_000);
      to = new Date(Date.now() + fallbackDays[1] * 86400_000);
      return { from, to };
    } else throw badRequest("from and to are required");
    if (to <= from) throw badRequest("to must be after from");
    if (to.getTime() - from.getTime() > MAX_RANGE_DAYS * 86400_000) throw badRequest(`range is limited to ${MAX_RANGE_DAYS} days`);
    return { from, to };
  };
  const setSessionCookie = (req: FastifyRequest, reply: FastifyReply, token: string, expiresAt: string) => {
    reply.setCookie(SESSION_COOKIE, token, {
      path: "/",
      httpOnly: true,
      sameSite: "lax",
      secure: req.protocol === "https",
      expires: new Date(expiresAt),
    });
  };

  app.get("/health", { config: PUBLIC, schema: { hide: true } }, async () => ({ ok: true }));
  app.get("/api/v1/openapi.json", { config: PUBLIC, schema: { hide: true } }, async () => app.swagger());

  // ---------- auth ----------
  app.get("/api/v1/auth/status", { config: PUBLIC, schema: { tags: ["auth"], response: { 200: Type.Object({ setupRequired: Type.Boolean(), authenticated: Type.Boolean() }) } } }, async (req) => ({
    setupRequired: !isSetUp(db),
    authenticated: !!principalFor(db, req),
  }));

  const LoginBody = Type.Object({
    password: Type.String({ minLength: 1, maxLength: 1000 }),
    mode: Type.Optional(Type.Union([Type.Literal("cookie"), Type.Literal("token")], { description: "token: return a device token instead of setting a cookie (iPhone app)" })),
    deviceName: Type.Optional(Type.String({ maxLength: 100 })),
  });
  const LoginReply = Type.Object({
    ok: Type.Boolean(),
    token: Type.Optional(Type.String()),
    mfaRequired: Type.Optional(Type.Boolean({ description: "Password was right; finish with POST /auth/login/mfa" })),
    mfaToken: Type.Optional(Type.String()),
    methods: Type.Optional(Type.Array(Type.String())),
    passkeyOptions: Type.Optional(Type.Unknown({ description: "WebAuthn request options, when a passkey can be used" })),
  });
  const rp = (req: FastifyRequest) => relyingParty(`${req.protocol}://${req.host}`);
  const SetupBody = Type.Object({ ...LoginBody.properties, setupCode: Type.String({ description: "Printed in the server log on first start" }) });
  const loginLimit = { rateLimit: { max: 10, timeWindow: "15 minutes" } };
  const publicLogin = { ...PUBLIC, ...loginLimit };

  const completeLogin = (req: FastifyRequest, reply: FastifyReply, body: Static<typeof LoginBody>) => {
    if (body.mode === "token") {
      const { token } = createToken(db, body.deviceName || "iPhone", "read-write", "device");
      return { ok: true, token };
    }
    const s = createSession(db);
    setSessionCookie(req, reply, s.token, s.expiresAt);
    return { ok: true };
  };

  app.post("/api/v1/auth/setup", { config: publicLogin, schema: { tags: ["auth"], body: SetupBody, response: { 200: LoginReply } } }, async (req, reply) => {
    const body = req.body as Static<typeof SetupBody>;
    await setupPassword(db, body.password, body.setupCode);
    return completeLogin(req, reply, body);
  });

  app.post("/api/v1/auth/login", { config: publicLogin, schema: { tags: ["auth"], body: LoginBody, response: { 200: LoginReply } } }, async (req, reply) => {
    const body = req.body as Static<typeof LoginBody>;
    if (!(await checkPassword(db, body.password))) throw new AppError(401, "unauthorized", "wrong password");
    if (mfaEnabled(db)) return { ok: false, ...(await beginMfa(db, rp(req), { mode: body.mode, deviceName: body.deviceName })) };
    return completeLogin(req, reply, body);
  });

  const MfaBody = Type.Object({
    mfaToken: Type.String(),
    code: Type.Optional(Type.String({ description: "6-digit authenticator code" })),
    recoveryCode: Type.Optional(Type.String()),
    passkey: Type.Optional(Type.Unknown({ description: "WebAuthn authentication response JSON" })),
  });
  app.post("/api/v1/auth/login/mfa", { config: publicLogin, schema: { tags: ["auth"], description: "Second sign-in step: one of code, recoveryCode or passkey.", body: MfaBody, response: { 200: LoginReply } } }, async (req, reply) => {
    const b = req.body as Static<typeof MfaBody>;
    const data = await completeMfa(db, rp(req), b.mfaToken, { code: b.code, recoveryCode: b.recoveryCode, passkey: b.passkey as never });
    return completeLogin(req, reply, { password: "", mode: data.mode as "cookie" | "token" | undefined, deviceName: data.deviceName as string | undefined });
  });

  // Passwordless sign-in with a passkey (it is two factors on its own).
  app.post("/api/v1/auth/passkey/options", { config: publicLogin, schema: { tags: ["auth"], response: { 200: Type.Object({ challengeId: Type.String(), options: Type.Unknown() }) } } }, async (req) =>
    passkeyLoginOptions(db, rp(req)),
  );
  const PasskeyLoginBody = Type.Object({
    challengeId: Type.String(),
    response: Type.Unknown(),
    mode: LoginBody.properties.mode,
    deviceName: LoginBody.properties.deviceName,
  });
  app.post("/api/v1/auth/passkey/login", { config: publicLogin, schema: { tags: ["auth"], body: PasskeyLoginBody, response: { 200: LoginReply } } }, async (req, reply) => {
    const b = req.body as Static<typeof PasskeyLoginBody>;
    await passkeyLogin(db, rp(req), b.challengeId, b.response as never);
    return completeLogin(req, reply, { password: "", mode: b.mode, deviceName: b.deviceName });
  });

  // Pairing a phone: a signed-in browser makes a one-time code (shown as a QR
  // code); the iPhone app trades it for a device token.
  app.post(
    "/api/v1/pairing",
    { schema: { tags: ["auth"], description: "One-time code for signing in the iPhone app. Lasts 10 minutes.", response: { 200: Type.Object({ code: Type.String(), expiresAt: Type.String() }) } } },
    async (req) => {
      requireUser(req);
      return createPairingCode();
    },
  );
  const PairBody = Type.Object({ code: Type.String({ minLength: 1, maxLength: 40 }), deviceName: LoginBody.properties.deviceName });
  app.post("/api/v1/auth/pair", { config: publicLogin, schema: { tags: ["auth"], body: PairBody, response: { 200: LoginReply } } }, async (req) => {
    const b = req.body as Static<typeof PairBody>;
    return { ok: true, token: redeemPairingCode(db, b.code, b.deviceName ?? "") };
  });

  // ---------- second factors (signed-in user) ----------
  const reauth = async (password: string) => {
    if (!(await checkPassword(db, password))) throw new AppError(403, "forbidden", "password is wrong");
  };
  const PasswordOnly = Type.Object({ password: Type.String() });
  const RecoveryReply = Type.Object({ recoveryCodes: Type.Optional(Type.Array(Type.String(), { description: "Shown once" })) });
  const PasskeyInfo = Type.Object({ id: Type.String(), name: Type.String(), createdAt: Type.String(), lastUsedAt: Type.Union([Type.String(), Type.Null()]) });

  app.get("/api/v1/auth/mfa", { schema: { tags: ["mfa"], response: { 200: Type.Object({ enabled: Type.Boolean(), totp: Type.Boolean(), passkeys: Type.Array(PasskeyInfo), recoveryCodesLeft: Type.Integer() }) } } }, async (req) => {
    requireUser(req);
    return mfaStatus(db);
  });
  app.post("/api/v1/auth/mfa/totp/setup", { config: loginLimit, schema: { tags: ["mfa"], description: "Returns a secret and otpauth:// URI to show as a QR code. Needs the password.", body: PasswordOnly, response: { 200: Type.Object({ secret: Type.String(), uri: Type.String() }) } } }, async (req) => {
    requireUser(req);
    await reauth((req.body as { password: string }).password);
    return startTotp(db);
  });
  app.post("/api/v1/auth/mfa/totp/confirm", { config: loginLimit, schema: { tags: ["mfa"], body: Type.Object({ code: Type.String() }), response: { 200: RecoveryReply } } }, async (req) => {
    requireUser(req);
    return confirmTotp(db, (req.body as { code: string }).code);
  });
  app.post("/api/v1/auth/mfa/totp/disable", { config: loginLimit, schema: { tags: ["mfa"], body: PasswordOnly, response: { 200: S.Ok } } }, async (req) => {
    requireUser(req);
    await reauth((req.body as { password: string }).password);
    disableTotp(db);
    return { ok: true };
  });
  app.post("/api/v1/auth/passkeys/register/options", { config: loginLimit, schema: { tags: ["mfa"], description: "Needs the password.", body: PasswordOnly, response: { 200: Type.Object({ challengeId: Type.String(), options: Type.Unknown() }) } } }, async (req) => {
    requireUser(req);
    await reauth((req.body as { password: string }).password);
    return passkeyRegistrationOptions(db, rp(req));
  });
  const RegisterBody = Type.Object({ challengeId: Type.String(), name: Type.String({ maxLength: 100 }), response: Type.Unknown() });
  app.post("/api/v1/auth/passkeys/register/verify", { schema: { tags: ["mfa"], body: RegisterBody, response: { 200: Type.Object({ passkey: PasskeyInfo, recoveryCodes: Type.Optional(Type.Array(Type.String())) }) } } }, async (req) => {
    requireUser(req);
    const b = req.body as Static<typeof RegisterBody>;
    return registerPasskey(db, rp(req), b.challengeId, b.name, b.response as never);
  });
  app.patch("/api/v1/auth/passkeys/:id", { schema: { tags: ["mfa"], params: S.IdParam, body: Type.Object({ name: Type.String({ minLength: 1, maxLength: 100 }) }), response: { 200: S.Ok } } }, async (req) => {
    requireUser(req);
    renamePasskey(db, (req.params as { id: string }).id, (req.body as { name: string }).name);
    return { ok: true };
  });
  app.post("/api/v1/auth/passkeys/:id/delete", { config: loginLimit, schema: { tags: ["mfa"], params: S.IdParam, body: PasswordOnly, response: { 200: S.Ok } } }, async (req) => {
    requireUser(req);
    await reauth((req.body as { password: string }).password);
    deletePasskey(db, (req.params as { id: string }).id);
    return { ok: true };
  });
  app.post("/api/v1/auth/recovery-codes", { config: loginLimit, schema: { tags: ["mfa"], description: "Replaces all recovery codes.", body: PasswordOnly, response: { 200: Type.Object({ recoveryCodes: Type.Array(Type.String()) }) } } }, async (req) => {
    requireUser(req);
    await reauth((req.body as { password: string }).password);
    return { recoveryCodes: newRecoveryCodes(db) };
  });

  app.post("/api/v1/auth/logout", { schema: { tags: ["auth"], response: { 200: S.Ok } } }, async (req, reply) => {
    const c = req.cookies?.[SESSION_COOKIE];
    if (c) endSession(db, c);
    if (req.principal?.tokenId && req.principal.user) revokeToken(db, req.principal.tokenId);
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return { ok: true };
  });

  const PasswordBody = Type.Object({ current: Type.String(), next: Type.String({ minLength: 10 }) });
  app.post("/api/v1/auth/password", { config: loginLimit, schema: { tags: ["auth"], body: PasswordBody, response: { 200: S.Ok } } }, async (req, reply) => {
    requireUser(req);
    const b = req.body as Static<typeof PasswordBody>;
    await changePassword(db, b.current, b.next);
    const s = createSession(db);
    setSessionCookie(req, reply, s.token, s.expiresAt);
    return { ok: true };
  });

  // ---------- tokens ----------
  app.get("/api/v1/tokens", { schema: { tags: ["tokens"], response: { 200: Type.Object({ items: Type.Array(S.ApiToken) }) } } }, async (req) => {
    requireUser(req);
    return { items: listTokens(db) };
  });
  const TokenBody = Type.Object({ name: Type.String({ minLength: 1, maxLength: 100 }), scope: Type.Union([Type.Literal("read"), Type.Literal("read-write")]) });
  app.post("/api/v1/tokens", { schema: { tags: ["tokens"], description: "The token is shown once.", body: TokenBody, response: { 200: Type.Object({ token: Type.String(), info: S.ApiToken }) } } }, async (req) => {
    requireUser(req);
    const b = req.body as Static<typeof TokenBody>;
    return createToken(db, b.name, b.scope, "api");
  });
  app.delete("/api/v1/tokens/:id", { schema: { tags: ["tokens"], params: S.IdParam, response: { 200: S.Ok } } }, async (req) => {
    requireUser(req);
    revokeToken(db, (req.params as { id: string }).id);
    return { ok: true };
  });

  // ---------- settings ----------
  const Settings = Type.Object({ timezone: Type.String() });
  app.get("/api/v1/settings", { schema: { tags: ["settings"], response: { 200: Settings } } }, async () => ({ timezone: defaultZone(db) }));
  app.patch("/api/v1/settings", { schema: { tags: ["settings"], body: Type.Partial(Settings), response: { 200: Settings } } }, async (req) => {
    requireUser(req);
    const b = req.body as Partial<Static<typeof Settings>>;
    if (b.timezone) setDefaultZone(db, b.timezone);
    return { timezone: defaultZone(db) };
  });

  // ---------- calendars ----------
  app.get("/api/v1/calendars", { schema: { tags: ["calendars"], response: { 200: Type.Object({ items: Type.Array(S.Calendar) }) } } }, async () => ({
    items: listCalendars(db),
  }));
  app.post("/api/v1/calendars", { schema: { tags: ["calendars"], body: S.CalendarInput, response: { 200: S.Calendar } } }, async (req) =>
    runChange(db, client(req), "create calendar", (c) => createCalendar(c, db, req.body as S.Static<typeof S.CalendarInput>)),
  );
  app.get("/api/v1/calendars/:id", { schema: { tags: ["calendars"], params: S.IdParam, response: { 200: S.Calendar } } }, async (req) =>
    getCalendar(db, (req.params as { id: string }).id),
  );
  app.patch("/api/v1/calendars/:id", { schema: { tags: ["calendars"], params: S.IdParam, body: S.CalendarInput, response: { 200: S.Calendar } } }, async (req) =>
    runChange(db, client(req), "update calendar", (c) => updateCalendar(c, db, (req.params as { id: string }).id, req.body as S.Static<typeof S.CalendarInput>)),
  );
  app.delete("/api/v1/calendars/:id", { schema: { tags: ["calendars"], params: S.IdParam, response: { 200: S.Ok } } }, async (req) => {
    runChange(db, client(req), "delete calendar", (c) => deleteCalendar(c, db, (req.params as { id: string }).id));
    return { ok: true };
  });

  // ---------- events ----------
  const EventsQuery = Type.Object({
    from: Type.Optional(Type.String({ description: "Date or date-time; required unless q is given" })),
    to: Type.Optional(Type.String()),
    calendar: Type.Optional(Type.String({ description: "Comma-separated calendar ids; default all" })),
    q: Type.Optional(Type.String({ description: "Text search in title, location and notes" })),
  });
  app.get(
    "/api/v1/events",
    {
      schema: {
        tags: ["events"],
        description: "Occurrences overlapping the range, repeating events expanded, birthdays and US holidays included unless filtered out by calendar.",
        querystring: EventsQuery,
        response: { 200: Type.Object({ items: Type.Array(Type.Union([S.EventOccurrence, S.BirthdayOccurrence, S.HolidayOccurrence])) }) },
      },
    },
    async (req) => {
      const q = req.query as Static<typeof EventsQuery>;
      const { from, to } = range(q, q.q ? [-365, 730] : undefined);
      const ids = q.calendar?.split(",").map((s) => s.trim()).filter(Boolean);
      const items = listAgenda(db, { from, to, calendarIds: ids, q: q.q });
      return { items };
    },
  );
  app.post("/api/v1/events", { schema: { tags: ["events"], body: S.EventCreate, response: { 200: S.EventDetail } } }, async (req) =>
    runChange(db, client(req), "create event", (c) => createEvent(c, db, req.body as S.Static<typeof S.EventCreate>)),
  );
  app.get("/api/v1/events/:id", { schema: { tags: ["events"], params: S.IdParam, response: { 200: S.EventDetail } } }, async (req) =>
    getEvent(db, splitOccurrenceId((req.params as { id: string }).id).eventId),
  );
  const target = (req: FastifyRequest) => {
    const { eventId, occurrence } = splitOccurrenceId((req.params as { id: string }).id);
    const q = req.query as Static<typeof S.TargetQuery>;
    return { eventId, target: { scope: q.scope, occurrence: q.occurrence ?? occurrence } };
  };
  app.patch(
    "/api/v1/events/:id",
    {
      schema: {
        tags: ["events"],
        description: 'For a repeating event, scope=this|following|all with occurrence=<original start> (or an occurrence id as :id). Returns the series edited ("following" returns the new series).',
        params: S.IdParam,
        querystring: S.TargetQuery,
        body: S.EventPatch,
        response: { 200: S.EventDetail },
      },
    },
    async (req) => {
      const { eventId, target: t } = target(req);
      return runChange(db, client(req), "update event", (c) => updateEvent(c, db, eventId, req.body as S.Static<typeof S.EventPatch>, t));
    },
  );
  app.delete("/api/v1/events/:id", { schema: { tags: ["events"], description: "Soft delete; restore within 30 days.", params: S.IdParam, querystring: S.TargetQuery, response: { 200: S.Ok } } }, async (req) => {
    const { eventId, target: t } = target(req);
    runChange(db, client(req), "delete event", (c) => deleteEvent(c, db, eventId, t));
    return { ok: true };
  });
  app.post("/api/v1/events/:id/restore", { schema: { tags: ["events"], params: S.IdParam, response: { 200: S.EventDetail } } }, async (req) =>
    runChange(db, client(req), "restore event", (c) => restoreEvent(c, db, (req.params as { id: string }).id)),
  );

  // ---------- free time ----------
  const FreeQuery = Type.Object({
    from: Type.String(),
    to: Type.String(),
    duration: Type.Integer({ minimum: 1, description: "Minutes" }),
    dayStart: Type.Optional(Type.String({ description: "HH:MM, default 08:00" })),
    dayEnd: Type.Optional(Type.String({ description: "HH:MM, default 20:00" })),
    timezone: Type.Optional(Type.String()),
  });
  app.get("/api/v1/freebusy", { schema: { tags: ["events"], querystring: FreeQuery, response: { 200: Type.Object({ items: Type.Array(S.FreeSlot) }) } } }, async (req) => {
    const q = req.query as Static<typeof FreeQuery>;
    const { from, to } = range(q);
    return { items: findFreeTime(db, { from, to, duration: q.duration, dayStart: q.dayStart, dayEnd: q.dayEnd, timezone: q.timezone }) };
  });

  // ---------- birthdays ----------
  app.get("/api/v1/birthdays", { schema: { tags: ["birthdays"], description: "All birthdays, soonest first.", querystring: Type.Object({ q: Type.Optional(Type.String()) }), response: { 200: Type.Object({ items: Type.Array(S.Birthday) }) } } }, async (req) => ({
    items: listBirthdays(db, (req.query as { q?: string }).q),
  }));
  app.post("/api/v1/birthdays", { schema: { tags: ["birthdays"], body: S.BirthdayCreate, response: { 200: S.Birthday } } }, async (req) =>
    runChange(db, client(req), "add birthday", (c) => createBirthday(c, db, req.body as S.Static<typeof S.BirthdayCreate>)),
  );
  app.get("/api/v1/birthdays/:id", { schema: { tags: ["birthdays"], params: S.IdParam, response: { 200: S.Birthday } } }, async (req) =>
    getBirthday(db, (req.params as { id: string }).id),
  );
  app.patch("/api/v1/birthdays/:id", { schema: { tags: ["birthdays"], params: S.IdParam, body: S.BirthdayPatch, response: { 200: S.Birthday } } }, async (req) =>
    runChange(db, client(req), "update birthday", (c) => updateBirthday(c, db, (req.params as { id: string }).id, req.body as S.Static<typeof S.BirthdayPatch>)),
  );
  app.delete("/api/v1/birthdays/:id", { schema: { tags: ["birthdays"], params: S.IdParam, response: { 200: S.Ok } } }, async (req) => {
    runChange(db, client(req), "delete birthday", (c) => deleteBirthday(c, db, (req.params as { id: string }).id));
    return { ok: true };
  });
  app.post("/api/v1/birthdays/:id/restore", { schema: { tags: ["birthdays"], params: S.IdParam, response: { 200: S.Birthday } } }, async (req) =>
    runChange(db, client(req), "restore birthday", (c) => restoreBirthday(c, db, (req.params as { id: string }).id)),
  );

  // ---------- reminders ----------
  const RemQuery = Type.Object({ from: Type.Optional(Type.String()), to: Type.Optional(Type.String()), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })) });
  app.get("/api/v1/reminders", { schema: { tags: ["reminders"], description: "Reminders due in the range (default: the next 30 days), soonest first, for scheduling local notifications.", querystring: RemQuery, response: { 200: Type.Object({ items: Type.Array(S.DueReminder) }) } } }, async (req) => {
    const q = req.query as Static<typeof RemQuery>;
    const { from, to } = range(q, [0, 30]);
    return { items: upcomingReminders(db, from, to, q.limit ?? 60) };
  });

  // ---------- import / export ----------
  const ImportQuery = Type.Object({ calendarId: Type.Optional(Type.String()) });
  app.post(
    "/api/v1/import",
    {
      schema: {
        tags: ["import"],
        description: "Send the .ics file as the body with Content-Type text/calendar and ?calendarId=, or JSON {calendarId, ics}.",
        querystring: ImportQuery,
        response: { 200: S.ImportResult },
      },
    },
    async (req) => {
      let calendarId = (req.query as Static<typeof ImportQuery>).calendarId;
      let ics: string;
      if (typeof req.body === "string") ics = req.body;
      else {
        const b = (req.body ?? {}) as { calendarId?: string; ics?: string };
        ics = b.ics ?? "";
        calendarId = b.calendarId ?? calendarId;
      }
      if (!calendarId) throw badRequest("calendarId is required");
      if (!ics.trim()) throw badRequest("the .ics file is empty");
      return runChange(db, client(req), "import", (c) => importIcs(c, db, calendarId!, ics));
    },
  );
  app.get("/api/v1/export.ics", { schema: { tags: ["import"], querystring: Type.Object({ calendar: Type.Optional(Type.String()) }) } }, async (req, reply) => {
    const ids = (req.query as { calendar?: string }).calendar?.split(",").filter(Boolean);
    const evCals = ids?.filter((i) => !BUILTIN_CALENDAR_IDS.includes(i));
    const body = exportIcs(db, {
      calendarIds: evCals?.length ? evCals : ids ? ["__none__"] : undefined,
      birthdays: !ids || ids.includes(BIRTHDAYS_CALENDAR_ID),
      holidays: !!ids?.includes(HOLIDAYS_CALENDAR_ID),
    });
    reply.header("content-type", "text/calendar; charset=utf-8").header("content-disposition", 'attachment; filename="calendar.ics"');
    return body;
  });

  // ---------- history & sync ----------
  const HistQuery = Type.Object({ limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })) });
  app.get("/api/v1/history", { schema: { tags: ["history"], querystring: HistQuery, response: { 200: Type.Object({ items: Type.Array(S.HistoryEntry) }) } } }, async (req) => ({
    items: listHistory(db, (req.query as Static<typeof HistQuery>).limit ?? 50),
  }));
  app.post("/api/v1/history/:id/revert", { schema: { tags: ["history"], description: "Puts everything the change touched back the way it was before it.", params: S.IdParam, response: { 200: S.Ok } } }, async (req) => {
    runChange(db, client(req), "revert", (c) => revertChange(c, db, (req.params as { id: string }).id));
    return { ok: true };
  });
  app.get("/api/v1/changes", { schema: { tags: ["history"], description: "Ids changed since a cursor; start with since=0 and keep the returned cursor.", querystring: Type.Object({ since: Type.Integer({ minimum: 0 }) }), response: { 200: Type.Object({ cursor: Type.Integer(), events: Type.Array(Type.String()), birthdays: Type.Array(Type.String()), calendars: Type.Array(Type.String()) }) } } }, async (req) =>
    changesSince(db, (req.query as { since: number }).since),
  );

  // Two-way sync with the iPhone app's own database (core/sync.ts).
  const SyncBody = Type.Object({
    since: Type.Integer({ minimum: 0, description: "Cursor from the last sync; 0 for everything" }),
    changes: Type.Optional(
      Type.Array(
        Type.Object({
          entity: Type.String(),
          id: Type.String(),
          row: Type.Union([Type.Null(), Type.Object({}, { additionalProperties: true })]),
          changedAt: Type.String(),
        }),
        { maxItems: 50_000 },
      ),
    ),
    settings: Type.Optional(Type.Record(Type.String(), Type.String())),
  });
  app.post(
    "/api/v1/sync",
    {
      bodyLimit: 32 * 1024 * 1024,
      schema: {
        tags: ["history"],
        description: "For the iPhone app: applies the rows it changed (newest change wins) and returns every row changed since `since`, with the new cursor.",
        body: SyncBody,
      },
    },
    async (req) => {
      requireUser(req);
      return runChange(db, client(req), "sync", (c) => serverSync(db, c, req.body as SyncRequest));
    },
  );

  // ---------- MCP and OAuth (Claude) ----------
  mcpRoutes(app, db);
  oauthRoutes(app, db, (req) => {
    const c = req.cookies?.[SESSION_COOKIE];
    return !!c && !!sessionPrincipal(db, c);
  });

  for (const p of opts.plugins ?? []) await p(app);
  return app;
}

/** Counts failures per key in a sliding window; hit() records one and says whether the key is now over the limit. */
function failureCounter(max: number, windowMs: number) {
  const hits = new Map<string, number[]>();
  return {
    hit(key: string): boolean {
      const now = Date.now();
      const list = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
      list.push(now);
      hits.set(key, list);
      if (hits.size > 10_000) hits.clear();
      return list.length > max;
    },
  };
}
