import { createHash, randomBytes, randomUUID } from "node:crypto";
import { hash, verify } from "@node-rs/argon2";
import type { DB } from "../db.js";
import { AppError, badRequest, conflict, notFound } from "./errors.js";
import { getSetting, setSetting } from "./settings.js";
import { nowIso } from "./store.js";

export type TokenScope = "read" | "read-write";

export interface Principal {
  /** Recorded in the audit log as the client that made a change. */
  client: string;
  scope: TokenScope;
  /** Logged-in user (web session or device token) rather than an API token. */
  user: boolean;
  tokenId?: string;
}

export interface ApiToken {
  id: string;
  name: string;
  scope: TokenScope;
  kind: "api" | "device";
  createdAt: string;
  lastUsedAt: string | null;
}

const SESSION_DAYS = 30;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const newSecret = (prefix: string) => `${prefix}_${randomBytes(32).toString("base64url")}`;

export function isSetUp(db: DB): boolean {
  return !!getSetting(db, "password_hash");
}

export async function setPassword(db: DB, password: string) {
  if (password.length < 10) throw badRequest("password must be at least 10 characters");
  setSetting(db, "password_hash", await hash(password));
}

/**
 * One-time code that first-run setup requires, so nobody else who reaches
 * the app before the owner can choose the password. Printed in the server
 * log and by `tcal setup-code` on the server.
 */
export function setupCode(db: DB): string | null {
  if (isSetUp(db)) return null;
  let code = getSetting(db, "setup_code");
  if (!code) {
    code = randomBytes(6).toString("hex");
    setSetting(db, "setup_code", code);
  }
  return code;
}

export async function setupPassword(db: DB, password: string, code: string) {
  if (isSetUp(db)) throw conflict("a password is already set");
  const expected = setupCode(db)!;
  if (code.trim().toLowerCase() !== expected) throw new AppError(403, "forbidden", "wrong setup code; find it with: journalctl -u tcal | grep 'setup code'");
  await setPassword(db, password);
  db.prepare("DELETE FROM settings WHERE key = 'setup_code'").run();
}

export async function checkPassword(db: DB, password: string): Promise<boolean> {
  const h = getSetting(db, "password_hash");
  if (!h) return false;
  try {
    return await verify(h, password);
  } catch {
    return false;
  }
}

export async function changePassword(db: DB, current: string, next: string) {
  if (!(await checkPassword(db, current))) throw new AppError(403, "forbidden", "current password is wrong");
  await setPassword(db, next);
  // Signing out everywhere else is the point of changing a password.
  db.prepare("DELETE FROM sessions").run();
  db.prepare("UPDATE api_tokens SET revoked_at = ? WHERE kind = 'device' AND revoked_at IS NULL").run(nowIso());
}

export function createSession(db: DB): { token: string; expiresAt: string } {
  const token = newSecret("tcs");
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 86400_000).toISOString();
  db.prepare("INSERT INTO sessions (id, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?)").run(
    randomUUID(),
    sha256(token),
    nowIso(),
    expiresAt,
  );
  return { token, expiresAt };
}

export function endSession(db: DB, token: string) {
  db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(sha256(token));
}

export function sessionPrincipal(db: DB, token: string): Principal | null {
  const row = db.prepare("SELECT * FROM sessions WHERE token_hash = ?").get(sha256(token)) as
    | { id: string; expires_at: string }
    | undefined;
  if (!row) return null;
  if (row.expires_at < nowIso()) {
    db.prepare("DELETE FROM sessions WHERE id = ?").run(row.id);
    return null;
  }
  return { client: "web", scope: "read-write", user: true };
}

export function createToken(db: DB, name: string, scope: TokenScope, kind: "api" | "device" = "api"): { token: string; info: ApiToken } {
  if (!name.trim()) throw badRequest("token name is required");
  if (scope !== "read" && scope !== "read-write") throw badRequest('scope must be "read" or "read-write"');
  const token = newSecret("tcal");
  const id = randomUUID();
  db.prepare(
    "INSERT INTO api_tokens (id, name, token_hash, scope, kind, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(id, name.trim(), sha256(token), scope, kind, nowIso());
  return { token, info: listTokens(db).find((t) => t.id === id)! };
}

export function listTokens(db: DB): ApiToken[] {
  return (
    db.prepare("SELECT * FROM api_tokens WHERE revoked_at IS NULL ORDER BY created_at").all() as {
      id: string;
      name: string;
      scope: TokenScope;
      kind: "api" | "device";
      created_at: string;
      last_used_at: string | null;
    }[]
  ).map((r) => ({ id: r.id, name: r.name, scope: r.scope, kind: r.kind, createdAt: r.created_at, lastUsedAt: r.last_used_at }));
}

export function revokeToken(db: DB, id: string) {
  const res = db.prepare("UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(nowIso(), id);
  if (!res.changes) throw notFound("token");
}

export function tokenPrincipal(db: DB, token: string): Principal | null {
  const row = db.prepare("SELECT * FROM api_tokens WHERE token_hash = ? AND revoked_at IS NULL").get(sha256(token)) as
    | { id: string; name: string; scope: TokenScope; kind: string; last_used_at: string | null }
    | undefined;
  if (!row) return null;
  // Write last-used at most once a minute.
  const now = nowIso();
  if (!row.last_used_at || Date.parse(now) - Date.parse(row.last_used_at) > 60_000) {
    db.prepare("UPDATE api_tokens SET last_used_at = ? WHERE id = ?").run(now, row.id);
  }
  return {
    client: row.kind === "device" ? `device:${row.name}` : `token:${row.name}`,
    scope: row.scope,
    user: row.kind === "device",
    tokenId: row.id,
  };
}

// ---------- pairing a phone ----------
// A signed-in browser makes a one-time code (shown as a QR code); the iPhone
// app trades it for a device token, with no password typed on the phone. Codes
// live in memory only: they last 10 minutes and a restart simply ends them.

const PAIR_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O or 1/I/L
export const PAIRING_MINUTES = 10;
const pairings = new Map<string, number>(); // sha256(code) -> expiry (ms)

const normalizePairCode = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, "");

export function createPairingCode(): { code: string; expiresAt: string } {
  const now = Date.now();
  for (const [k, exp] of pairings) if (exp <= now) pairings.delete(k);
  const bytes = randomBytes(10);
  let raw = "";
  for (const b of bytes) raw += PAIR_ALPHABET[b % PAIR_ALPHABET.length];
  const expires = now + PAIRING_MINUTES * 60_000;
  pairings.set(sha256(raw), expires);
  return { code: `${raw.slice(0, 5)}-${raw.slice(5)}`, expiresAt: new Date(expires).toISOString() };
}

/** Uses up a pairing code and returns a new device token for the phone. */
export function redeemPairingCode(db: DB, code: string, deviceName: string): string {
  const key = sha256(normalizePairCode(code));
  const exp = pairings.get(key);
  pairings.delete(key);
  if (!exp || exp <= Date.now()) throw new AppError(401, "unauthorized", "that pairing code is wrong or has expired; make a new one in Settings on the web");
  return createToken(db, deviceName || "iPhone", "read-write", "device").token;
}
