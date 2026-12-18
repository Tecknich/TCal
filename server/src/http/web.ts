import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import type { FastifyInstance, FastifyReply } from "fastify";

/**
 * Serves the built web app (web/dist) at /. Paths that are not files get
 * index.html, so the app's own routes work on reload. The page itself holds
 * no data, so it is public; everything it shows comes from the API, which
 * requires a session.
 */

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

// FullCalendar adds its styles at run time, hence 'unsafe-inline' for styles only.
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join("; ");

/** The first folder that holds a built index.html: TCAL_WEB_DIR, ../web/dist (repo), ../web (systemd install). */
export function findWebDir(serverDir = process.cwd()): string | null {
  const candidates = [process.env.TCAL_WEB_DIR, join(serverDir, "../web/dist"), join(serverDir, "../web")].filter(Boolean) as string[];
  for (const c of candidates) if (existsSync(join(c, "index.html"))) return resolve(c);
  return null;
}

export function webApp(dir: string) {
  const root = resolve(dir);
  return (app: FastifyInstance) => {
    const send = (reply: FastifyReply, file: string) => {
      const ext = extname(file);
      reply.header("content-type", TYPES[ext] ?? "application/octet-stream");
      if (ext === ".html") {
        reply.header("content-security-policy", CSP).header("cache-control", "no-cache");
      } else if (file.startsWith(join(root, "assets") + sep)) {
        reply.header("cache-control", "public, max-age=31536000, immutable"); // hashed names
      } else {
        reply.header("cache-control", "no-cache");
      }
      return reply.send(readFileSync(file));
    };
    const handler = async (req: { params: unknown }, reply: FastifyReply) => {
      const rest = ((req.params as { "*"?: string })["*"] ?? "").replace(/^\/+/, "");
      // Unknown API paths stay JSON 404s instead of turning into the app.
      if (/^(api|mcp)(\/|$)/.test(rest)) {
        return reply.status(404).send({ error: { code: "not_found", message: "no such route" } });
      }
      if (rest) {
        const file = resolve(root, rest);
        if (file.startsWith(root + sep) && existsSync(file) && statSync(file).isFile()) return send(reply, file);
        // A missing asset is a real 404, not the app.
        if (extname(rest)) return reply.status(404).send({ error: { code: "not_found", message: "no such file" } });
      }
      return send(reply, join(root, "index.html"));
    };
    const opts = { config: { public: true }, schema: { hide: true } } as const;
    app.get("/", opts, handler);
    app.get("/*", opts, handler);
  };
}
