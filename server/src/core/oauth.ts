import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { DB } from "../db.js";
import { createToken, type TokenScope } from "./auth.js";
import { AppError } from "./errors.js";
import { nowIso } from "./store.js";

/**
 * A small OAuth 2.1 authorization server, just enough for Claude's custom
 * connectors: dynamic client registration, authorization code + PKCE (S256),
 * and a token endpoint. The access token it hands out is an ordinary API
 * token (listed and revocable in Settings), so the MCP endpoint needs nothing
 * new. Approval needs the owner's normal sign-in (password + second step).
 */

export interface OAuthClient {
  id: string;
  name: string;
  redirectUris: string[];
}

/**
 * Where an approval may send the code: Claude's hosted callback, and loopback
 * addresses for Claude Code (any port). Nothing else, so a code can't be
 * phished to another site even if someone gets the owner to click Allow.
 */
export function allowedRedirect(uri: string): boolean {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.hash || u.username || u.password) return false;
  if (u.protocol === "https:" && ["claude.ai", "claude.com"].includes(u.hostname) && !u.port && u.pathname === "/api/mcp/auth_callback") return true;
  if (u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) return true;
  return false;
}

export class OAuthError extends AppError {
  constructor(
    readonly oauthCode: string,
    message: string,
    status = 400,
  ) {
    super(status, oauthCode, message);
  }
}

export function registerClient(db: DB, body: { client_name?: unknown; redirect_uris?: unknown }): OAuthClient {
  const uris = body.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > 10 || !uris.every((u) => typeof u === "string")) {
    throw new OAuthError("invalid_redirect_uri", "redirect_uris must be a list of URLs");
  }
  const bad = uris.find((u) => !allowedRedirect(u));
  if (bad) throw new OAuthError("invalid_redirect_uri", `redirect URI not allowed: ${bad}`);
  const name = typeof body.client_name === "string" && body.client_name.trim() ? body.client_name.trim().slice(0, 100) : "OAuth app";
  const id = `tco_${randomUUID()}`;
  db.prepare("INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)").run(id, name, JSON.stringify(uris), nowIso());
  return { id, name, redirectUris: uris };
}

export function getClient(db: DB, id: string): OAuthClient | null {
  const r = db.prepare("SELECT * FROM oauth_clients WHERE id = ?").get(id) as { id: string; name: string; redirect_uris: string } | undefined;
  return r ? { id: r.id, name: r.name, redirectUris: JSON.parse(r.redirect_uris) } : null;
}

/** Loopback redirects match on everything but the port (RFC 8252). */
export function redirectMatches(client: OAuthClient, uri: string): boolean {
  if (client.redirectUris.includes(uri)) return true;
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.protocol !== "http:") return false;
  return client.redirectUris.some((r) => {
    const v = new URL(r);
    return v.protocol === "http:" && v.hostname === u.hostname && v.pathname === u.pathname && v.search === u.search;
  });
}

export interface AuthorizeRequest {
  client: OAuthClient;
  redirectUri: string;
  state?: string;
  codeChallenge: string;
  scope: TokenScope;
}

// Authorization codes live in memory for 5 minutes and work once.
interface PendingCode {
  clientId: string;
  redirectUri: string;
  challenge: string;
  scope: TokenScope;
  expires: number;
}
const codes = new Map<string, PendingCode>();
const CODE_TTL = 5 * 60_000;
const sha256 = (s: string) => createHash("sha256").update(s).digest();

export function issueCode(req: AuthorizeRequest): string {
  const now = Date.now();
  for (const [k, v] of codes) if (v.expires < now) codes.delete(k);
  const code = randomBytes(32).toString("base64url");
  codes.set(sha256(code).toString("hex"), {
    clientId: req.client.id,
    redirectUri: req.redirectUri,
    challenge: req.codeChallenge,
    scope: req.scope,
    expires: now + CODE_TTL,
  });
  return code;
}

export function exchangeCode(
  db: DB,
  p: { code?: string; client_id?: string; redirect_uri?: string; code_verifier?: string },
): { access_token: string; token_type: "Bearer"; scope: string } {
  if (!p.code || !p.client_id || !p.code_verifier) throw new OAuthError("invalid_request", "code, client_id and code_verifier are required");
  const key = sha256(p.code).toString("hex");
  const pending = codes.get(key);
  codes.delete(key); // one use, even when the rest is wrong
  if (!pending || pending.expires < Date.now()) throw new OAuthError("invalid_grant", "the code is unknown, used or expired");
  if (pending.clientId !== p.client_id) throw new OAuthError("invalid_grant", "the code was issued to another client");
  if (p.redirect_uri !== undefined && p.redirect_uri !== pending.redirectUri) throw new OAuthError("invalid_grant", "redirect_uri does not match");
  if (sha256(p.code_verifier).toString("base64url") !== pending.challenge) throw new OAuthError("invalid_grant", "PKCE verification failed");
  const client = getClient(db, p.client_id);
  if (!client) throw new OAuthError("invalid_client", "unknown client", 401);
  const day = new Date().toISOString().slice(0, 10);
  const { token } = createToken(db, `${client.name} (connected ${day})`, pending.scope, "api");
  return { access_token: token, token_type: "Bearer", scope: scopeString(pending.scope) };
}

export const SCOPES = ["calendar:read", "calendar:write"];
export const scopeString = (s: TokenScope) => (s === "read" ? "calendar:read" : "calendar:read calendar:write");

/** Requested scope → the most it may get. No scope asked for means read-write (the owner can narrow it on the approval page). */
export function requestedScope(scope: string | undefined): TokenScope {
  if (!scope) return "read-write";
  // Unknown scopes are ignored rather than refused.
  const parts = scope.split(/\s+/).filter((p) => SCOPES.includes(p));
  if (!parts.length) return "read-write";
  return parts.includes("calendar:write") ? "read-write" : "read";
}
