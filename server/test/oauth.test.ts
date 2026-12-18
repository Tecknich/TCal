import { createHash, randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { openDb } from "../src/db.js";
import { buildApp } from "../src/http/app.js";
import { setDefaultZone } from "../src/core/settings.js";
import { createSession, listTokens } from "../src/core/auth.js";

let app: FastifyInstance;
let db: ReturnType<typeof openDb>;
let cookie: string;
const CB = "https://claude.ai/api/mcp/auth_callback";
const verifier = randomBytes(32).toString("base64url");
const challenge = createHash("sha256").update(verifier).digest("base64url");

beforeEach(async () => {
  db = openDb(":memory:");
  setDefaultZone(db, "Europe/London");
  app = await buildApp({ db });
  cookie = `tcal_session=${createSession(db).token}`;
});

const form = (o: Record<string, string>) => new URLSearchParams(o).toString();
const FORM = { "content-type": "application/x-www-form-urlencoded" };

async function register(redirect = CB) {
  return app.inject({ method: "POST", url: "/oauth/register", payload: { client_name: "Claude", redirect_uris: [redirect] } });
}
function authParams(clientId: string, extra: Record<string, string> = {}) {
  return { response_type: "code", client_id: clientId, redirect_uri: CB, state: "xyz", code_challenge: challenge, code_challenge_method: "S256", ...extra };
}
async function approve(clientId: string, extra: Record<string, string> = {}) {
  const r = await app.inject({
    method: "POST",
    url: "/oauth/authorize",
    headers: { cookie, ...FORM, origin: "http://localhost:80" },
    payload: form({ ...authParams(clientId), decision: "allow", ...extra }),
  });
  return r;
}
async function token(clientId: string, code: string, v = verifier) {
  return app.inject({ method: "POST", url: "/oauth/token", headers: FORM, payload: form({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: CB, code_verifier: v }) });
}

describe("OAuth for the Claude connector", () => {
  it("advertises itself from the 401 on /mcp", async () => {
    const r = await app.inject({ method: "POST", url: "/mcp", payload: {} });
    expect(r.statusCode).toBe(401);
    expect(r.headers["www-authenticate"]).toBe('Bearer resource_metadata="http://localhost:80/.well-known/oauth-protected-resource/mcp"');
    const pr = (await app.inject({ url: "/.well-known/oauth-protected-resource/mcp" })).json();
    expect(pr.resource).toBe("http://localhost:80/mcp");
    const as = (await app.inject({ url: "/.well-known/oauth-authorization-server" })).json();
    expect(as.registration_endpoint).toBe("http://localhost:80/oauth/register");
    expect(as.code_challenge_methods_supported).toEqual(["S256"]);
  });

  it("only registers Claude's callback and loopback addresses", async () => {
    expect((await register()).statusCode).toBe(201);
    expect((await register("http://localhost/callback")).statusCode).toBe(201);
    expect((await register("https://evil.example/cb")).statusCode).toBe(400);
    expect((await register("https://claude.ai.evil.example/api/mcp/auth_callback")).statusCode).toBe(400);
  });

  it("sends a signed-out owner to sign in, then shows the approval page", async () => {
    const id = (await register()).json().client_id;
    const url = `/oauth/authorize?${form(authParams(id))}`;
    const out = await app.inject({ url });
    expect(out.statusCode).toBe(302);
    expect(out.headers.location).toBe(`/?continue=${encodeURIComponent(url)}`);
    const page = await app.inject({ url, headers: { cookie } });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain("<strong>Claude</strong> wants to use your calendar");
    expect(page.headers["content-security-policy"]).toContain("form-action 'self' https://claude.ai");
    // A bad client or return address is shown, never redirected to.
    expect((await app.inject({ url: `/oauth/authorize?${form(authParams(id, { redirect_uri: "https://evil.example/cb" }))}`, headers: { cookie } })).statusCode).toBe(400);
    // Missing PKCE goes back to the client as an error.
    const noPkce = await app.inject({ url: `/oauth/authorize?${form(authParams(id, { code_challenge_method: "plain" }))}`, headers: { cookie } });
    expect(noPkce.headers.location).toMatch(/^https:\/\/claude\.ai\/api\/mcp\/auth_callback\?error=invalid_request/);
  });

  it("issues a code on Allow and a working token for it, once", async () => {
    const id = (await register()).json().client_id;
    const r = await approve(id);
    expect(r.statusCode).toBe(302);
    const back = new URL(r.headers.location as string);
    expect(back.origin + back.pathname).toBe(CB);
    expect(back.searchParams.get("state")).toBe("xyz");
    const code = back.searchParams.get("code")!;

    expect((await token(id, code, "wrong-verifier-wrong-verifier-wrong-verifier")).json().error).toBe("invalid_grant");
    // That attempt used the code up.
    expect((await token(id, code)).json().error).toBe("invalid_grant");

    const code2 = new URL((await approve(id)).headers.location as string).searchParams.get("code")!;
    const t = await token(id, code2);
    expect(t.statusCode).toBe(200);
    expect(t.json().token_type).toBe("Bearer");
    expect(t.json().scope).toBe("calendar:read calendar:write");
    const list = await app.inject({
      method: "POST",
      url: "/mcp",
      headers: { authorization: `Bearer ${t.json().access_token}`, accept: "application/json, text/event-stream", "content-type": "application/json" },
      payload: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    });
    expect(list.statusCode).toBe(200);
    expect(list.json().result.tools).toHaveLength(14);
    expect(listTokens(db).map((x) => x.name)[0]).toMatch(/^Claude \(connected \d{4}-\d{2}-\d{2}\)$/);
  });

  it("can be limited to read-only, or denied", async () => {
    const id = (await register()).json().client_id;
    const code = new URL((await approve(id, { access: "read" })).headers.location as string).searchParams.get("code")!;
    expect((await token(id, code)).json().scope).toBe("calendar:read");
    expect(listTokens(db)[0].scope).toBe("read");

    const denied = new URL((await approve(id, { decision: "deny" })).headers.location as string);
    expect(denied.searchParams.get("error")).toBe("access_denied");
    expect(denied.searchParams.get("code")).toBeNull();
  });

  it("refuses approval without the owner's session or from another site", async () => {
    const id = (await register()).json().client_id;
    const noSession = await app.inject({ method: "POST", url: "/oauth/authorize", headers: FORM, payload: form({ ...authParams(id), decision: "allow" }) });
    expect(noSession.statusCode).toBe(401);
    const crossSite = await app.inject({ method: "POST", url: "/oauth/authorize", headers: { cookie, ...FORM, origin: "https://evil.example" }, payload: form({ ...authParams(id), decision: "allow" }) });
    expect(crossSite.statusCode).toBe(403);
  });
});
