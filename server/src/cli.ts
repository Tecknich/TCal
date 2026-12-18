// Owner commands, run where the server runs: tcal <command>
// (Docker: docker compose exec tcal tcal <command>)
import { createInterface } from "node:readline/promises";
import { resolve } from "node:path";
import { openDb } from "./db.js";
import { setPassword, setupCode } from "./core/auth.js";
import { disableTotp, totpEnabled } from "./core/mfa.js";

const db = openDb(resolve(process.env.TCAL_DB ?? "./data/tcal.db"));
const cmd = process.argv[2];

async function ask(q: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const a = await rl.question(q);
  rl.close();
  return a;
}

switch (cmd) {
  case "setup-code": {
    const c = setupCode(db);
    console.log(c ? `First-run setup code: ${c}` : "A password is already set; no setup code needed.");
    break;
  }
  case "reset-mfa": {
    disableTotp(db);
    db.prepare("DELETE FROM passkeys").run();
    db.prepare("DELETE FROM recovery_codes").run();
    console.log("Authenticator app, passkeys and recovery codes removed. Sign in with the password, then set them up again.");
    break;
  }
  case "reset-password": {
    const p = await ask("New password (at least 10 characters): ");
    await setPassword(db, p);
    db.prepare("DELETE FROM sessions").run();
    db.prepare("UPDATE api_tokens SET revoked_at = ? WHERE kind = 'device' AND revoked_at IS NULL").run(new Date().toISOString());
    console.log("Password changed; every browser and phone is signed out.");
    const keys = (db.prepare("SELECT COUNT(*) n FROM passkeys").get() as { n: number }).n;
    if (keys || totpEnabled(db)) {
      const a = await ask(`Also remove ${keys} passkey(s)${totpEnabled(db) ? " and the authenticator app" : ""}? Do this if you think someone else added one. [y/N] `);
      if (/^y/i.test(a.trim())) {
        disableTotp(db);
        db.prepare("DELETE FROM passkeys").run();
        db.prepare("DELETE FROM recovery_codes").run();
        console.log("Second factors removed; set them up again after signing in.");
      } else console.log("Passkeys and the authenticator app still work. Remove them with: tcal reset-mfa");
    }
    break;
  }
  default:
    console.log("usage: tcal setup-code | reset-mfa | reset-password");
    process.exitCode = 1;
}
db.close();
