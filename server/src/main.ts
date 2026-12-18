import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { openDb } from "./db.js";
import { buildApp } from "./http/app.js";
import { findWebDir, webApp } from "./http/web.js";
import { purge, snapshot } from "./core/maintenance.js";
import { setupCode } from "./core/auth.js";

const dbPath = resolve(process.env.TCAL_DB ?? "./data/tcal.db");
const backupDir = resolve(process.env.TCAL_BACKUP_DIR ?? join(dirname(dbPath), "backups"));
const port = Number(process.env.TCAL_PORT ?? 3000);
const host = process.env.TCAL_HOST ?? "127.0.0.1";

mkdirSync(dirname(dbPath), { recursive: true });
const db = openDb(dbPath);

const webDir = findWebDir();
const app = await buildApp({
  db,
  logger: true,
  corsOrigins: process.env.TCAL_CORS_ORIGINS?.split(",").filter(Boolean),
  // e.g. the Caddy on another machine that terminates HTTPS for this app
  trustedProxies: process.env.TCAL_TRUSTED_PROXIES?.split(",").map((s) => s.trim()).filter(Boolean),
  allowOnly: process.env.TCAL_ALLOW_ONLY?.split(",").map((s) => s.trim()).filter(Boolean),
  plugins: webDir ? [webApp(webDir)] : [],
});
app.log.info(webDir ? { webDir } : {}, webDir ? "serving the web app" : "no built web app found; API only");

if (!process.env.TCAL_ORIGIN && process.env.NODE_ENV === "production") {
  app.log.warn("TCAL_ORIGIN is not set: passkeys and the Claude connector need the calendar's public address, e.g. https://calendar.example.com");
}

const code = setupCode(db);
if (code) app.log.warn(`No password yet. First-run setup code: ${code}`);

async function daily() {
  try {
    purge(db);
    await snapshot(db, backupDir);
    app.log.info({ backupDir }, "daily maintenance done");
  } catch (err) {
    app.log.error(err, "daily maintenance failed");
  }
}
void daily();
setInterval(daily, 24 * 3600_000).unref();

const shutdown = async () => {
  await app.close();
  db.close();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

await app.listen({ port, host });
