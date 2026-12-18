import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { openDb } from "../src/db.js";
import { buildApp } from "../src/http/app.js";
import { findWebDir, webApp } from "../src/http/web.js";

let app: FastifyInstance;
const root = mkdtempSync(join(tmpdir(), "tcal-web-"));
const dist = join(root, "web", "dist");

beforeAll(async () => {
  mkdirSync(join(dist, "assets"), { recursive: true });
  writeFileSync(join(dist, "index.html"), "<!doctype html><title>app</title>");
  writeFileSync(join(dist, "assets", "app-abc123.js"), "console.log(1)");
  writeFileSync(join(dist, "manifest.webmanifest"), "{}");
  writeFileSync(join(root, "secret.txt"), "nope");
  app = await buildApp({ db: openDb(":memory:"), plugins: [webApp(dist)] });
});
afterAll(() => app.close());

const get = (url: string) => app.inject({ method: "GET", url });

describe("web app", () => {
  it("finds the built app next to the server", () => {
    expect(findWebDir(join(root, "server"))).toBe(dist);
  });

  it("serves the page without signing in, with a content security policy", async () => {
    for (const url of ["/", "/birthdays", "/some/app/route"]) {
      const r = await get(url);
      expect(r.statusCode).toBe(200);
      expect(r.body).toContain("<title>app</title>");
      expect(r.headers["content-security-policy"]).toContain("script-src 'self'");
      expect(r.headers["cache-control"]).toBe("no-cache");
    }
  });

  it("serves files with types; hashed assets are cached long", async () => {
    const js = await get("/assets/app-abc123.js");
    expect(js.headers["content-type"]).toContain("text/javascript");
    expect(js.headers["cache-control"]).toContain("immutable");
    expect((await get("/manifest.webmanifest")).headers["content-type"]).toContain("application/manifest+json");
  });

  it("keeps API and missing files as 404s, and the API still needs sign-in", async () => {
    expect((await get("/api/v1/nothing")).statusCode).toBe(404);
    expect((await get("/mcp")).statusCode).toBe(401); // the MCP endpoint, which needs a token
    expect((await get("/mcp/other")).statusCode).toBe(404);
    expect((await get("/assets/missing.js")).statusCode).toBe(404);
    expect((await get("/api/v1/events?from=2026-01-01&to=2026-02-01")).statusCode).toBe(401);
  });

  it("never serves files outside the app folder", async () => {
    for (const url of ["/../../secret.txt", "/%2e%2e/%2e%2e/secret.txt", "/..%2f..%2fsecret.txt", "/assets/..%2f..%2f..%2fsecret.txt"]) {
      const r = await get(url);
      expect(r.body).not.toContain("nope");
    }
  });
});
