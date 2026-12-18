import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import { Secret, TOTP } from "otpauth";
import type { DB } from "../db.js";
import { AppError, badRequest, notFound } from "./errors.js";
import { getSetting, setSetting } from "./settings.js";
import { nowIso } from "./store.js";

/**
 * Second factors for the single account: authenticator-app codes (TOTP),
 * passkeys (WebAuthn), and one-time recovery codes. Passkeys can also sign
 * in on their own, since a passkey with user verification is already two
 * factors (the device and its unlock).
 */

const ISSUER = "TCal";
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const unauthorized = (msg: string) => new AppError(401, "unauthorized", msg);

// ---------- relying party (where passkeys are valid) ----------

export interface RelyingParty {
  rpID: string;
  origins: string[];
}

/** From TCAL_ORIGIN (e.g. https://calendar.example.com); otherwise from the request, for development. */
export function relyingParty(requestOrigin: string): RelyingParty {
  const configured = process.env.TCAL_ORIGIN?.split(",").map((s) => s.trim()).filter(Boolean);
  const origins = configured?.length ? configured : [requestOrigin];
  return { rpID: new URL(origins[0]).hostname, origins };
}

// ---------- short-lived challenges (memory only) ----------

interface Pending {
  purpose: "login-mfa" | "passkey-login" | "passkey-register";
  expires: number;
  attempts: number;
  /** WebAuthn challenge, when one was issued. */
  challenge?: string;
  /** Carried from the password step to the final login. */
  data?: Record<string, unknown>;
}

const pending = new Map<string, Pending>();
const TTL = 5 * 60_000;
const MAX_ATTEMPTS = 5;

function putPending(p: Omit<Pending, "expires" | "attempts">): string {
  const now = Date.now();
  for (const [k, v] of pending) if (v.expires < now) pending.delete(k);
  const id = randomBytes(24).toString("base64url");
  pending.set(id, { ...p, expires: now + TTL, attempts: 0 });
  return id;
}

function takePending(id: string, purpose: Pending["purpose"]): Pending {
  const p = pending.get(id);
  if (!p || p.purpose !== purpose || p.expires < Date.now()) {
    pending.delete(id);
    throw unauthorized("sign-in step expired; start again");
  }
  return p;
}

/** Counts a failed attempt; drops the challenge after too many. */
function failed(id: string, p: Pending, msg: string): never {
  p.attempts++;
  if (p.attempts >= MAX_ATTEMPTS) pending.delete(id);
  throw unauthorized(msg);
}

// ---------- status ----------

export interface PasskeyInfo {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface MfaStatus {
  enabled: boolean;
  totp: boolean;
  passkeys: PasskeyInfo[];
  recoveryCodesLeft: number;
}

function passkeyRows(db: DB) {
  return db.prepare("SELECT * FROM passkeys ORDER BY created_at").all() as {
    id: string;
    name: string;
    public_key: Buffer;
    counter: number;
    transports: string;
    created_at: string;
    last_used_at: string | null;
  }[];
}

export function totpEnabled(db: DB): boolean {
  return !!getSetting(db, "totp_secret");
}

export function mfaEnabled(db: DB): boolean {
  return totpEnabled(db) || passkeyRows(db).length > 0;
}

export function mfaStatus(db: DB): MfaStatus {
  const left = (db.prepare("SELECT COUNT(*) n FROM recovery_codes WHERE used_at IS NULL").get() as { n: number }).n;
  return {
    enabled: mfaEnabled(db),
    totp: totpEnabled(db),
    passkeys: passkeyRows(db).map((r) => ({ id: r.id, name: r.name, createdAt: r.created_at, lastUsedAt: r.last_used_at })),
    recoveryCodesLeft: left,
  };
}

// ---------- recovery codes ----------

/** Replaces all recovery codes; returns the new ones (shown once). */
export function newRecoveryCodes(db: DB): string[] {
  const codes = Array.from({ length: 10 }, () => {
    const raw = randomBytes(5).toString("hex"); // 10 hex chars
    return `${raw.slice(0, 5)}-${raw.slice(5)}`;
  });
  db.transaction(() => {
    db.prepare("DELETE FROM recovery_codes").run();
    const ins = db.prepare("INSERT INTO recovery_codes (id, code_hash) VALUES (?, ?)");
    for (const c of codes) ins.run(randomUUID(), sha256(c));
  })();
  return codes;
}

function useRecoveryCode(db: DB, code: string): boolean {
  const norm = code.trim().toLowerCase().replace(/\s/g, "");
  const withDash = norm.includes("-") ? norm : `${norm.slice(0, 5)}-${norm.slice(5)}`;
  const res = db.prepare("UPDATE recovery_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL").run(nowIso(), sha256(withDash));
  return res.changes === 1;
}

/** Recovery codes are created with the first second factor, so nobody is locked out. */
function ensureRecoveryCodes(db: DB): string[] | undefined {
  const n = (db.prepare("SELECT COUNT(*) n FROM recovery_codes").get() as { n: number }).n;
  return n === 0 ? newRecoveryCodes(db) : undefined;
}

// ---------- TOTP ----------

function totpFor(secret: string): TOTP {
  return new TOTP({ issuer: ISSUER, label: "calendar", algorithm: "SHA1", digits: 6, period: 30, secret: Secret.fromBase32(secret) });
}

/** Starts enrolment: a new secret that only takes effect once a code from it is confirmed. */
export function startTotp(db: DB): { secret: string; uri: string } {
  if (totpEnabled(db)) throw badRequest("an authenticator app is already set up; turn it off first to replace it");
  const secret = new Secret({ size: 20 }).base32;
  setSetting(db, "totp_pending_secret", secret);
  return { secret, uri: totpFor(secret).toString() };
}

/** Checks a code, refusing reuse of a code (or an older one) already accepted. */
function checkTotp(db: DB, secret: string, code: string, lastStepKey: string): boolean {
  const clean = code.replace(/\s/g, "");
  if (!/^\d{6}$/.test(clean)) return false;
  const delta = totpFor(secret).validate({ token: clean, window: 1 });
  if (delta === null) return false;
  const step = Math.floor(Date.now() / 30_000) + delta;
  const last = Number(getSetting(db, lastStepKey) ?? "0");
  if (step <= last) return false;
  setSetting(db, lastStepKey, String(step));
  return true;
}

export function confirmTotp(db: DB, code: string): { recoveryCodes?: string[] } {
  if (totpEnabled(db)) throw badRequest("an authenticator app is already set up; turn it off first to replace it");
  const secret = getSetting(db, "totp_pending_secret");
  if (!secret) throw badRequest("start authenticator setup first");
  if (!checkTotp(db, secret, code, "totp_pending_last_step")) throw badRequest("that code is not right; check the time on your phone and try the next one");
  setSetting(db, "totp_secret", secret);
  setSetting(db, "totp_last_step", getSetting(db, "totp_pending_last_step") ?? "0");
  db.prepare("DELETE FROM settings WHERE key IN ('totp_pending_secret', 'totp_pending_last_step')").run();
  return { recoveryCodes: ensureRecoveryCodes(db) };
}

export function disableTotp(db: DB) {
  db.prepare("DELETE FROM settings WHERE key IN ('totp_secret', 'totp_last_step')").run();
}

// ---------- passkeys ----------

const USER_ID = new TextEncoder().encode("tcal-owner");

export async function passkeyRegistrationOptions(db: DB, rp: RelyingParty) {
  const options = await generateRegistrationOptions({
    rpName: "TCal",
    rpID: rp.rpID,
    userName: "calendar",
    userDisplayName: "Calendar",
    userID: USER_ID,
    attestationType: "none",
    excludeCredentials: passkeyRows(db).map((r) => ({ id: r.id, transports: JSON.parse(r.transports) })),
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
  });
  const challengeId = putPending({ purpose: "passkey-register", challenge: options.challenge });
  return { challengeId, options };
}

export async function registerPasskey(
  db: DB,
  rp: RelyingParty,
  challengeId: string,
  name: string,
  response: RegistrationResponseJSON,
): Promise<{ passkey: PasskeyInfo; recoveryCodes?: string[] }> {
  const p = takePending(challengeId, "passkey-register");
  pending.delete(challengeId);
  let v;
  try {
    v = await verifyRegistrationResponse({
      response,
      expectedChallenge: p.challenge!,
      expectedOrigin: rp.origins,
      expectedRPID: rp.rpID,
      requireUserVerification: true,
    });
  } catch (e) {
    throw badRequest(`passkey not accepted: ${(e as Error).message}`);
  }
  if (!v.verified) throw badRequest("passkey not accepted");
  const c = v.registrationInfo.credential;
  const t = nowIso();
  db.prepare("INSERT INTO passkeys (id, name, public_key, counter, transports, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
    c.id,
    name.trim() || "Passkey",
    Buffer.from(c.publicKey),
    c.counter,
    JSON.stringify(c.transports ?? []),
    t,
  );
  return {
    passkey: { id: c.id, name: name.trim() || "Passkey", createdAt: t, lastUsedAt: null },
    recoveryCodes: ensureRecoveryCodes(db),
  };
}

export function renamePasskey(db: DB, id: string, name: string) {
  if (!name.trim()) throw badRequest("name is required");
  if (!db.prepare("UPDATE passkeys SET name = ? WHERE id = ?").run(name.trim(), id).changes) throw notFound("passkey");
}

export function deletePasskey(db: DB, id: string) {
  if (!db.prepare("DELETE FROM passkeys WHERE id = ?").run(id).changes) throw notFound("passkey");
}

async function authOptions(db: DB, rp: RelyingParty) {
  const rows = passkeyRows(db);
  return generateAuthenticationOptions({
    rpID: rp.rpID,
    allowCredentials: rows.map((r) => ({ id: r.id, transports: JSON.parse(r.transports) })),
    userVerification: "required",
  });
}

async function verifyPasskey(db: DB, rp: RelyingParty, challenge: string, response: AuthenticationResponseJSON): Promise<boolean> {
  const row = passkeyRows(db).find((r) => r.id === response?.id);
  if (!row) return false;
  try {
    const v = await verifyAuthenticationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: rp.origins,
      expectedRPID: rp.rpID,
      credential: { id: row.id, publicKey: new Uint8Array(row.public_key), counter: row.counter, transports: JSON.parse(row.transports) },
      requireUserVerification: true,
    });
    if (!v.verified) return false;
    db.prepare("UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?").run(v.authenticationInfo.newCounter, nowIso(), row.id);
    return true;
  } catch {
    return false;
  }
}

// ---------- login steps ----------

export interface MfaChallenge {
  mfaRequired: true;
  mfaToken: string;
  methods: ("totp" | "passkey" | "recovery")[];
  passkeyOptions?: Awaited<ReturnType<typeof authOptions>>;
}

/** After a correct password: issue the second step. `data` is returned when it is completed. */
export async function beginMfa(db: DB, rp: RelyingParty, data: Record<string, unknown>): Promise<MfaChallenge> {
  const hasPasskeys = passkeyRows(db).length > 0;
  const passkeyOptions = hasPasskeys ? await authOptions(db, rp) : undefined;
  const mfaToken = putPending({ purpose: "login-mfa", challenge: passkeyOptions?.challenge, data });
  const methods: MfaChallenge["methods"] = [];
  if (totpEnabled(db)) methods.push("totp");
  if (hasPasskeys) methods.push("passkey");
  methods.push("recovery");
  return { mfaRequired: true, mfaToken, methods, ...(passkeyOptions ? { passkeyOptions } : {}) };
}

export interface SecondFactor {
  code?: string;
  recoveryCode?: string;
  passkey?: AuthenticationResponseJSON;
}

/** Completes the second step; returns the data saved by beginMfa. */
export async function completeMfa(db: DB, rp: RelyingParty, mfaToken: string, f: SecondFactor): Promise<Record<string, unknown>> {
  const p = takePending(mfaToken, "login-mfa");
  let ok = false;
  if (f.code) {
    const secret = getSetting(db, "totp_secret");
    ok = !!secret && checkTotp(db, secret, f.code, "totp_last_step");
  } else if (f.recoveryCode) {
    ok = useRecoveryCode(db, f.recoveryCode);
  } else if (f.passkey && p.challenge) {
    ok = await verifyPasskey(db, rp, p.challenge, f.passkey);
  } else {
    throw badRequest("send code, recoveryCode or passkey");
  }
  if (!ok) failed(mfaToken, p, "that did not work; try again");
  pending.delete(mfaToken);
  return p.data ?? {};
}

/** Passwordless sign-in with a passkey: step 1. */
export async function passkeyLoginOptions(db: DB, rp: RelyingParty) {
  if (!passkeyRows(db).length) throw badRequest("no passkeys are set up");
  const options = await authOptions(db, rp);
  return { challengeId: putPending({ purpose: "passkey-login", challenge: options.challenge }), options };
}

/** Passwordless sign-in with a passkey: step 2. */
export async function passkeyLogin(db: DB, rp: RelyingParty, challengeId: string, response: AuthenticationResponseJSON) {
  const p = takePending(challengeId, "passkey-login");
  if (!(await verifyPasskey(db, rp, p.challenge!, response))) failed(challengeId, p, "passkey not accepted");
  pending.delete(challengeId);
}

/** For tests: compare strings in constant time. */
export const safeEqual = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
