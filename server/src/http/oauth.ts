import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { DB } from "../db.js";
import type { TokenScope } from "../core/auth.js";
import {
  type AuthorizeRequest,
  exchangeCode,
  getClient,
  issueCode,
  OAuthError,
  redirectMatches,
  registerClient,
  requestedScope,
  SCOPES,
} from "../core/oauth.js";

/** The address people and Claude use: TCAL_ORIGIN when set, otherwise from the request (development). */
export function publicOrigin(req: FastifyRequest): string {
  const configured = process.env.TCAL_ORIGIN?.split(",")[0]?.trim();
  return (configured || `${req.protocol}://${req.host}`).replace(/\/+$/, "");
}

export const resourceMetadataUrl = (req: FastifyRequest) => `${publicOrigin(req)}/.well-known/oauth-protected-resource/mcp`;

const PUBLIC = { public: true } as const;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** OAuth for Claude's custom connector: discovery, client registration, approval page and token endpoint. */
export function oauthRoutes(app: FastifyInstance, db: DB, isSignedIn: (req: FastifyRequest) => boolean) {
  const protectedResource = async (req: FastifyRequest) => ({
    resource: `${publicOrigin(req)}/mcp`,
    authorization_servers: [publicOrigin(req)],
    bearer_methods_supported: ["header"],
    scopes_supported: SCOPES,
    resource_name: "Calendar",
  });
  const hidden = { config: PUBLIC, schema: { hide: true } } as const;
  app.get("/.well-known/oauth-protected-resource", hidden, protectedResource);
  app.get("/.well-known/oauth-protected-resource/mcp", hidden, protectedResource);
  app.get("/.well-known/oauth-authorization-server", hidden, async (req) => {
    const o = publicOrigin(req);
    return {
      issuer: o,
      authorization_endpoint: `${o}/oauth/authorize`,
      token_endpoint: `${o}/oauth/token`,
      registration_endpoint: `${o}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: SCOPES,
    };
  });

  app.register(async (scope) => {
    // OAuth sends forms; only these routes accept them.
    scope.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: 64 * 1024 }, (_req, body, done) => {
      done(null, Object.fromEntries(new URLSearchParams(body as string)));
    });
    const oauthError = (reply: FastifyReply, err: unknown) => {
      if (err instanceof OAuthError) return reply.status(err.status).header("cache-control", "no-store").send({ error: err.oauthCode, error_description: err.message });
      throw err;
    };

    scope.post("/oauth/register", { config: { ...PUBLIC, rateLimit: { max: 20, timeWindow: "1 hour" } }, schema: { hide: true } }, async (req, reply) => {
      try {
        const c = registerClient(db, (req.body ?? {}) as Record<string, unknown>);
        return reply.status(201).send({
          client_id: c.id,
          client_name: c.name,
          redirect_uris: c.redirectUris,
          grant_types: ["authorization_code"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
          client_id_issued_at: Math.floor(Date.now() / 1000),
        });
      } catch (err) {
        return oauthError(reply, err);
      }
    });

    scope.post("/oauth/token", { config: { ...PUBLIC, rateLimit: { max: 30, timeWindow: "15 minutes" } }, schema: { hide: true } }, async (req, reply) => {
      const b = (req.body ?? {}) as Record<string, string | undefined>;
      try {
        if (b.grant_type !== "authorization_code") throw new OAuthError("unsupported_grant_type", "only authorization_code is supported");
        return reply.header("cache-control", "no-store").send(exchangeCode(db, b));
      } catch (err) {
        return oauthError(reply, err);
      }
    });

    // ---------- approval ----------
    type Q = Record<string, string | undefined>;
    /** Checks the request. Problems with the client or redirect are shown here; the rest go back to the client. */
    const parse = (q: Q): { ok: AuthorizeRequest } | { page: string } | { redirect: string } => {
      const client = q.client_id ? getClient(db, q.client_id) : null;
      if (!client) return { page: "This connection request names an app the calendar doesn't know. Start again from Claude." };
      if (!q.redirect_uri || !redirectMatches(client, q.redirect_uri)) return { page: "This connection request has a return address that isn't allowed." };
      const back = (error: string, description: string) => {
        const u = new URL(q.redirect_uri!);
        u.searchParams.set("error", error);
        u.searchParams.set("error_description", description);
        if (q.state) u.searchParams.set("state", q.state);
        return { redirect: u.toString() };
      };
      if (q.response_type !== "code") return back("unsupported_response_type", "only response_type=code is supported");
      if (!q.code_challenge || q.code_challenge_method !== "S256") return back("invalid_request", "PKCE with S256 is required");
      return { ok: { client, redirectUri: q.redirect_uri, state: q.state, codeChallenge: q.code_challenge, scope: requestedScope(q.scope) } };
    };
    const FIELDS = ["response_type", "client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "scope", "resource"];

    scope.get("/oauth/authorize", { config: PUBLIC, schema: { hide: true } }, async (req, reply) => {
      const q = req.query as Q;
      const r = parse(q);
      if ("page" in r) return page(reply, 400, "Can't connect", `<p>${esc(r.page)}</p>`);
      if ("redirect" in r) return reply.redirect(r.redirect);
      if (!isSignedIn(req)) {
        // Sign in with the web app (password and second step), which comes back here.
        return reply.redirect(`/?continue=${encodeURIComponent(req.url)}`);
      }
      const { client, redirectUri, scope: max } = r.ok;
      const host = new URL(redirectUri).host;
      const hidden = FIELDS.filter((f) => q[f] !== undefined)
        .map((f) => `<input type="hidden" name="${f}" value="${esc(q[f]!)}">`)
        .join("");
      const body = `
        <p><strong>${esc(client.name)}</strong> wants to use your calendar. It will return to <strong>${esc(host)}</strong>.</p>
        <form method="post" action="/oauth/authorize">
          ${hidden}
          <fieldset>
            <legend>Allow it to</legend>
            <label><input type="radio" name="access" value="read-write" ${max === "read-write" ? "checked" : "disabled"}> See and change events and birthdays</label>
            <label><input type="radio" name="access" value="read" ${max === "read" ? "checked" : ""}> Only see them</label>
          </fieldset>
          <p class="muted">You can disconnect it any time under Settings › API tokens.</p>
          <div class="row">
            <button name="decision" value="deny" class="btn">Deny</button>
            <button name="decision" value="allow" class="btn primary">Allow</button>
          </div>
        </form>`;
      return page(reply, 200, "Connect to your calendar", body, new URL(redirectUri).origin);
    });

    // Not public: needs the signed-in owner, and the app's same-site check guards it against other sites.
    scope.post("/oauth/authorize", { schema: { hide: true } }, async (req, reply) => {
      if (!req.principal?.user || req.headers.authorization) return page(reply, 403, "Can't connect", "<p>Sign in to the calendar first.</p>");
      const b = (req.body ?? {}) as Q;
      const r = parse(b);
      if ("page" in r) return page(reply, 400, "Can't connect", `<p>${esc(r.page)}</p>`);
      if ("redirect" in r) return reply.redirect(r.redirect);
      const u = new URL(r.ok.redirectUri);
      if (b.state) u.searchParams.set("state", b.state);
      if (b.decision !== "allow") {
        u.searchParams.set("error", "access_denied");
        u.searchParams.set("error_description", "The owner did not allow the connection");
      } else {
        const access: TokenScope = b.access === "read" || r.ok.scope === "read" ? "read" : "read-write";
        u.searchParams.set("code", issueCode({ ...r.ok, scope: access }));
        u.searchParams.set("iss", publicOrigin(req));
      }
      return reply.redirect(u.toString(), 302);
    });
  });
}

function page(reply: FastifyReply, status: number, title: string, body: string, formTarget?: string) {
  const csp = [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    // Browsers apply form-action to the redirect after the form, so the client's callback must be allowed.
    `form-action 'self'${formTarget ? ` ${formTarget}` : ""}`,
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].join("; ");
  return reply
    .status(status)
    .header("content-type", "text/html; charset=utf-8")
    .header("content-security-policy", csp)
    .header("cache-control", "no-store")
    .send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: Canvas; }
  main { max-width: 26rem; margin: 1rem; padding: 1.5rem; border: 1px solid #8884; border-radius: 12px; }
  h1 { font-size: 1.3rem; margin-top: 0; }
  fieldset { border: 1px solid #8884; border-radius: 8px; margin: 1rem 0; }
  label { display: block; margin: .4rem 0; }
  .muted { opacity: .7; font-size: .9rem; }
  .row { display: flex; gap: .5rem; justify-content: flex-end; }
  .btn { font: inherit; padding: .5rem 1rem; border-radius: 8px; border: 1px solid #8886; background: transparent; color: inherit; cursor: pointer; }
  .primary { background: #2563eb; color: white; border-color: #2563eb; }
</style></head>
<body><main><h1>${esc(title)}</h1>${body}</main></body></html>`);
}
