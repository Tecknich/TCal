import { browserSupportsWebAuthn, startAuthentication } from "@simplewebauthn/browser";
import { type FormEvent, type ReactNode, useState } from "react";
import { ApiError, type LoginReply, post } from "./api";
import { deviceName, forgetServer, isNative, normalizeServer, saveToken, serverUrl, setServer } from "./native";
import { errText } from "./ui";

/** The iPhone app asks for a device token instead of a cookie. */
const tokenMode = () => (isNative ? { mode: "token", deviceName: deviceName() } : {});

/** Keeps the device token from a finished sign-in (iPhone app only). */
async function signedIn(r: LoginReply) {
  if (r.token) await saveToken(r.token);
}

/** Passkeys are tied to the server's web address, so the iPhone app signs in with codes instead. */
const passkeysHere = () => !isNative && browserSupportsWebAuthn();

function AuthCard({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="auth">
      <div className="auth-card">
        <img src="/icon.svg" alt="" width={56} height={56} />
        <h1>{title}</h1>
        {children}
      </div>
    </main>
  );
}

export function Setup({ onDone }: { onDone: () => void }) {
  const [code, setCode] = useState("");
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setErr("");
    if (pw.length < 10) return setErr("The password needs at least 10 characters.");
    if (pw !== pw2) return setErr("The two passwords don't match.");
    setBusy(true);
    try {
      await signedIn(await post<LoginReply>("/auth/setup", { password: pw, setupCode: code.trim(), ...tokenMode() }));
      onDone();
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthCard title="Set up your calendar">
      <p className="muted">
        Choose the password for this calendar. You need the one-time setup code: run <code>tcal setup-code</code> on the calendar
        server (with Docker: <code>docker compose exec tcal tcal setup-code</code>), or look for it in the server log.
      </p>
      <form onSubmit={submit} className="stack">
        <label>
          Setup code
          <input value={code} onChange={(e) => setCode(e.target.value)} autoComplete="one-time-code" required autoFocus />
        </label>
        <label>
          Password
          <input type="password" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="new-password" minLength={10} required />
        </label>
        <label>
          Password again
          <input type="password" value={pw2} onChange={(e) => setPw2(e.target.value)} autoComplete="new-password" minLength={10} required />
        </label>
        {err && <p className="error" role="alert">{err}</p>}
        <button className="btn primary" disabled={busy}>
          {busy ? "Setting up…" : "Set password and sign in"}
        </button>
        <p className="muted small">After signing in you can add a passkey or an authenticator app under Settings.</p>
      </form>
    </AuthCard>
  );
}

type Step = { kind: "password" } | { kind: "mfa"; reply: LoginReply };

export function Login({ onDone }: { onDone: () => void }) {
  const [step, setStep] = useState<Step>({ kind: "password" });
  const [pw, setPw] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const canPasskey = passkeysHere();

  const run = async (fn: () => Promise<void>) => {
    setErr("");
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      const name = (e as { name?: string }).name;
      if (name === "NotAllowedError" || name === "AbortError") setErr("The passkey prompt was closed or timed out.");
      else setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const submitPassword = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const r = await post<LoginReply>("/auth/login", { password: pw, ...tokenMode() });
      setPw("");
      if (r.mfaRequired) setStep({ kind: "mfa", reply: r });
      else {
        await signedIn(r);
        onDone();
      }
    });
  };

  const passkeyOnly = () =>
    run(async () => {
      let o: { challengeId: string; options: unknown };
      try {
        o = await post("/auth/passkey/options");
      } catch (e) {
        if (e instanceof ApiError && e.status === 400) throw new Error("No passkeys are set up yet. Sign in with your password, then add one in Settings.");
        throw e;
      }
      const response = await startAuthentication({ optionsJSON: o.options as never });
      await signedIn(await post<LoginReply>("/auth/passkey/login", { challengeId: o.challengeId, response, ...tokenMode() }));
      onDone();
    });

  if (step.kind === "mfa") {
    return (
      <AuthCard title="Second step">
        <SecondStep
          reply={step.reply}
          busy={busy}
          err={err}
          run={run}
          onDone={onDone}
          onRestart={() => {
            setErr("");
            setStep({ kind: "password" });
          }}
        />
      </AuthCard>
    );
  }

  return (
    <AuthCard title="Sign in">
      <form onSubmit={submitPassword} className="stack">
        <input type="text" name="username" value="calendar" autoComplete="username" readOnly hidden />
        <label>
          Password
          <input type="password" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="current-password" required autoFocus />
        </label>
        {err && <p className="error" role="alert">{err}</p>}
        <button className="btn primary" disabled={busy}>
          {busy ? "Signing in…" : "Sign in"}
        </button>
      </form>
      {canPasskey && (
        <>
          <div className="or">or</div>
          <button type="button" className="btn" onClick={passkeyOnly} disabled={busy}>
            Sign in with a passkey
          </button>
        </>
      )}
      {isNative && <ServerLine />}
    </AuthCard>
  );
}

function SecondStep(props: {
  reply: LoginReply;
  busy: boolean;
  err: string;
  run: (fn: () => Promise<void>) => Promise<void>;
  onDone: () => void;
  onRestart: () => void;
}) {
  const methods = props.reply.methods ?? [];
  const [method, setMethod] = useState<"totp" | "recovery">(methods.includes("totp") ? "totp" : "recovery");
  const [code, setCode] = useState("");
  const token = props.reply.mfaToken!;
  const hasPasskey = methods.includes("passkey") && !!props.reply.passkeyOptions && passkeysHere();

  const finish = (body: Record<string, unknown>) =>
    props.run(async () => {
      try {
        await signedIn(await post<LoginReply>("/auth/login/mfa", { mfaToken: token, ...body }));
      } catch (e) {
        if (e instanceof ApiError && /expired/.test(e.message)) {
          props.onRestart();
          throw new Error("That sign-in took too long or had too many tries. Enter your password again.");
        }
        throw e;
      }
      props.onDone();
    });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const c = code.replace(/\s+/g, "");
    setCode("");
    void finish(method === "totp" ? { code: c } : { recoveryCode: c });
  };

  const usePasskey = () =>
    props.run(async () => {
      const response = await startAuthentication({ optionsJSON: props.reply.passkeyOptions as never });
      await signedIn(await post<LoginReply>("/auth/login/mfa", { mfaToken: token, passkey: response }));
      props.onDone();
    });

  return (
    <div className="stack">
      {hasPasskey && (
        <>
          <button type="button" className="btn primary" onClick={usePasskey} disabled={props.busy}>
            Use a passkey
          </button>
          <div className="or">or</div>
        </>
      )}
      <form onSubmit={submit} className="stack">
        <label>
          {method === "totp" ? "Code from your authenticator app" : "Recovery code"}
          <input
            value={code}
            onChange={(e) => setCode(e.target.value)}
            inputMode={method === "totp" ? "numeric" : "text"}
            autoComplete="one-time-code"
            placeholder={method === "totp" ? "123456" : "xxxxx-xxxxx"}
            required
            autoFocus={!hasPasskey}
          />
        </label>
        {props.err && <p className="error" role="alert">{props.err}</p>}
        <button className={`btn${hasPasskey ? "" : " primary"}`} disabled={props.busy}>
          Continue
        </button>
      </form>
      <div className="links">
        {methods.includes("totp") && method === "recovery" && (
          <button type="button" className="link" onClick={() => setMethod("totp")}>
            Use an authenticator code
          </button>
        )}
        {method === "totp" && (
          <button type="button" className="link" onClick={() => setMethod("recovery")}>
            Use a recovery code
          </button>
        )}
        <button type="button" className="link" onClick={props.onRestart}>
          Start over
        </button>
      </div>
    </div>
  );
}

/** iPhone app: the calendar server's address, asked for on first launch. */
export function ServerSetup({ onDone }: { onDone: () => void }) {
  const [addr, setAddr] = useState(serverUrl() ?? "");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setErr("");
    let origin: string;
    try {
      origin = normalizeServer(addr);
    } catch {
      return setErr("That doesn't look like a web address.");
    }
    setBusy(true);
    try {
      await setServer(origin);
      onDone();
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthCard title="Connect to your calendar">
      <p className="muted">Enter the address you open the calendar at in a browser.</p>
      <form onSubmit={submit} className="stack">
        <label>
          Server address
          <input
            type="url"
            inputMode="url"
            value={addr}
            onChange={(e) => setAddr(e.target.value)}
            placeholder="https://calendar.example.com"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            required
            autoFocus
          />
        </label>
        {err && <p className="error" role="alert">{err}</p>}
        <button className="btn primary" disabled={busy}>
          {busy ? "Checking…" : "Continue"}
        </button>
      </form>
    </AuthCard>
  );
}

/** Shows which server the iPhone app talks to, with a way to change it. */
export function ServerLine() {
  return (
    <p className="muted small">
      {serverUrl()}{" "}
      <button
        type="button"
        className="link"
        onClick={() =>
          void forgetServer().then(() => {
            location.hash = "";
            location.reload();
          })
        }
      >
        Change server
      </button>
    </p>
  );
}
