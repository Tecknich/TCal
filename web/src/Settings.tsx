import { browserSupportsWebAuthn, startRegistration } from "@simplewebauthn/browser";
import { DateTime } from "luxon";
import QRCode from "qrcode";
import { type FormEvent, type ReactNode, useCallback, useEffect, useState } from "react";
import { ServerLine } from "./Auth";
import { isNative } from "./native";
import { type ApiToken, type Calendar, type HistoryEntry, type ImportResult, type MfaStatus, type PasskeyInfo, api, del, get, patch, post } from "./api";
import { Modal, errText, useToast } from "./ui";

const fmt = (iso: string | null) => (iso ? DateTime.fromISO(iso).toFormat("d LLL yyyy, HH:mm") : "never");

function Section({ title, id, children }: { title: string; id: string; children: ReactNode }) {
  return (
    <section className="card" id={id} aria-labelledby={`${id}-h`}>
      <h2 id={`${id}-h`}>{title}</h2>
      {children}
    </section>
  );
}

export function SettingsPage(props: { calendars: Calendar[]; zone: string; onCalendarsChanged: () => void; onZoneChanged: () => void; onSignOut: () => void; onDataChanged: () => void }) {
  return (
    <div className="page settings">
      <div className="page-head">
        <h1>Settings</h1>
      </div>
      <nav className="settings-nav" aria-label="Settings sections">
        {/* Buttons, not #anchors: the URL hash is the app's page (#/settings), so an anchor would leave Settings. */}
        {[
          ["s-cals", "Calendars"],
          ["s-security", "Sign-in"],
          ["s-tokens", "API tokens"],
          ["s-import", "Import"],
          ["s-history", "History"],
        ].map(([id, label]) => (
          <button key={id} type="button" className="link" onClick={() => document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" })}>
            {label}
          </button>
        ))}
      </nav>
      <CalendarsSection calendars={props.calendars} onChanged={props.onCalendarsChanged} />
      <TimezoneSection zone={props.zone} onChanged={props.onZoneChanged} />
      <SecuritySection onSignOut={props.onSignOut} />
      <TokensSection />
      <ImportSection calendars={props.calendars} onImported={props.onDataChanged} />
      <HistorySection onReverted={() => { props.onDataChanged(); props.onCalendarsChanged(); }} />
      <section className="card">
        <button type="button" className="btn" onClick={props.onSignOut}>
          Sign out
        </button>
        {isNative && <ServerLine />}
      </section>
    </div>
  );
}

// ---------- calendars ----------

function CalendarsSection({ calendars, onChanged }: { calendars: Calendar[]; onChanged: () => void }) {
  const toast = useToast();
  const [name, setName] = useState("");
  const [color, setColor] = useState("#33b679");

  const run = async (fn: () => Promise<unknown>, msg?: string) => {
    try {
      await fn();
      if (msg) toast(msg);
      onChanged();
    } catch (e) {
      toast(errText(e), { error: true });
    }
  };

  const add = (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    void run(() => post("/calendars", { name: name.trim(), color }), "Calendar added").then(() => setName(""));
  };

  return (
    <Section title="Calendars" id="s-cals">
      <ul className="settings-list">
        {calendars.map((c) => (
          <CalendarRow key={c.id} c={c} run={run} canDelete={!c.builtin && calendars.filter((x) => !x.builtin).length > 1} />
        ))}
      </ul>
      <form className="row wrap" onSubmit={add}>
        <input aria-label="New calendar name" placeholder="New calendar, e.g. Work" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} />
        <input type="color" aria-label="Colour" value={color} onChange={(e) => setColor(e.target.value)} />
        <button className="btn">Add calendar</button>
      </form>
    </Section>
  );
}

function CalendarRow({ c, run, canDelete }: { c: Calendar; run: (fn: () => Promise<unknown>, msg?: string) => Promise<void>; canDelete: boolean }) {
  const [name, setName] = useState(c.name);
  useEffect(() => setName(c.name), [c.name]);
  const save = () => {
    if (name.trim() && name.trim() !== c.name) void run(() => patch(`/calendars/${c.id}`, { name: name.trim() }));
  };
  return (
    <li className="row">
      <input type="color" aria-label={`Colour of ${c.name}`} value={c.color} onChange={(e) => void run(() => patch(`/calendars/${c.id}`, { color: e.target.value }))} />
      <input aria-label="Calendar name" className="grow" value={name} onChange={(e) => setName(e.target.value)} onBlur={save} onKeyDown={(e) => e.key === "Enter" && save()} />
      {c.builtin && <span className="muted small">{c.id === "birthdays" ? "from Birthdays" : "built in"}</span>}
      {canDelete && (
        <button
          type="button"
          className="btn small danger"
          onClick={() => {
            if (confirm(`Delete the calendar “${c.name}” and its events? You can undo this from History for 30 days.`)) void run(() => del(`/calendars/${c.id}`), "Calendar deleted");
          }}
        >
          Delete
        </button>
      )}
    </li>
  );
}

// ---------- timezone ----------

function TimezoneSection({ zone, onChanged }: { zone: string; onChanged: () => void }) {
  const toast = useToast();
  const zones = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.("timeZone") ?? [zone];
  const device = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const set = async (tz: string) => {
    try {
      await patch("/settings", { timezone: tz });
      onChanged();
      toast("Time zone saved");
    } catch (e) {
      toast(errText(e), { error: true });
    }
  };
  return (
    <Section title="Time zone" id="s-tz">
      <p className="muted small">The calendar shows times in this zone, and new events are created in it.</p>
      <div className="row wrap">
        <select aria-label="Time zone" value={zone} onChange={(e) => void set(e.target.value)}>
          {(zones.includes(zone) ? zones : [zone, ...zones]).map((z) => (
            <option key={z} value={z}>
              {z.replaceAll("_", " ")}
            </option>
          ))}
        </select>
        {device && device !== zone && (
          <button type="button" className="btn small" onClick={() => void set(device)}>
            Use this device's zone ({device.replaceAll("_", " ")})
          </button>
        )}
      </div>
    </Section>
  );
}

// ---------- sign-in & security ----------

function RecoveryCodes({ codes, onClose }: { codes: string[]; onClose: () => void }) {
  const text = codes.join("\n");
  return (
    <Modal
      title="Your recovery codes"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={() => void navigator.clipboard?.writeText(text)}>
            Copy
          </button>
          <a className="btn" href={`data:text/plain;charset=utf-8,${encodeURIComponent(text + "\n")}`} download="calendar-recovery-codes.txt">
            Download
          </a>
          <button type="button" className="btn primary" onClick={onClose}>
            I've saved them
          </button>
        </>
      }
    >
      <p>Each code signs you in once if you lose your phone or passkeys. They are shown only now; keep them somewhere safe, like a password manager.</p>
      <ul className="codes" aria-label="Recovery codes">
        {codes.map((c) => (
          <li key={c}>
            <code>{c}</code>
          </li>
        ))}
      </ul>
    </Modal>
  );
}

/** Asks for the password before a sensitive change. */
function PasswordAsk({ title, text, confirm, onSubmit, onClose, extra }: { title: string; text: string; confirm: string; onSubmit: (pw: string) => Promise<void>; onClose: () => void; extra?: ReactNode }) {
  const [pw, setPw] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr("");
    try {
      await onSubmit(pw);
    } catch (e) {
      const name = (e as { name?: string }).name;
      setErr(name === "NotAllowedError" ? "The passkey prompt was closed or timed out." : errText(e));
      setBusy(false);
    }
  };
  return (
    <Modal
      title={title}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form="pw-ask" className="btn primary" disabled={busy}>
            {confirm}
          </button>
        </>
      }
    >
      <form id="pw-ask" className="stack" onSubmit={submit}>
        <p>{text}</p>
        {extra}
        <label>
          Your password
          <input type="password" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="current-password" required autoFocus />
        </label>
        {err && <p className="error" role="alert">{err}</p>}
      </form>
    </Modal>
  );
}

type Dialog =
  | null
  | { kind: "totp-start" }
  | { kind: "totp-confirm"; secret: string; uri: string; qr: string }
  | { kind: "totp-off" }
  | { kind: "passkey-add" }
  | { kind: "passkey-remove"; p: PasskeyInfo }
  | { kind: "codes-new" }
  | { kind: "codes"; codes: string[] }
  | { kind: "password" };

function SecuritySection({ onSignOut }: { onSignOut: () => void }) {
  const toast = useToast();
  const [st, setSt] = useState<MfaStatus | null>(null);
  const [dlg, setDlg] = useState<Dialog>(null);
  const [keyName, setKeyName] = useState("");
  const [code, setCode] = useState("");
  const [err, setErr] = useState("");
  const load = useCallback(() => get<MfaStatus>("/auth/mfa").then(setSt).catch((e) => toast(errText(e), { error: true })), [toast]);
  useEffect(() => void load(), [load]);
  const close = () => {
    setDlg(null);
    setErr("");
    setCode("");
    void load();
  };
  const showCodes = (codes?: string[]) => (codes?.length ? setDlg({ kind: "codes", codes }) : close());
  const webauthn = !isNative && browserSupportsWebAuthn();

  return (
    <Section title="Sign-in and security" id="s-security">
      <div className="sec-item">
        <div>
          <strong>Password</strong>
          <p className="muted small">Changing it signs out every other browser and phone.</p>
        </div>
        <button type="button" className="btn small" onClick={() => setDlg({ kind: "password" })}>
          Change
        </button>
      </div>

      <div className="sec-item">
        <div>
          <strong>Two-step sign-in</strong>
          <p className="muted small">
            {st?.enabled ? "On. Signing in with the password also needs a passkey, an authenticator code or a recovery code." : "Off. Add a passkey or an authenticator app to turn it on."}
          </p>
        </div>
        <span className={`badge${st?.enabled ? " on" : ""}`}>{st?.enabled ? "On" : "Off"}</span>
      </div>

      <div className="sec-item">
        <div>
          <strong>Passkeys</strong>
          <p className="muted small">Sign in with your fingerprint, face or device PIN. A passkey can also sign you in on its own.</p>
          <ul className="settings-list">
            {st?.passkeys.map((p) => (
              <li key={p.id} className="row">
                <span className="grow">
                  {p.name}
                  <span className="muted small"> · added {fmt(p.createdAt)} · last used {fmt(p.lastUsedAt)}</span>
                </span>
                <button
                  type="button"
                  className="btn small"
                  onClick={async () => {
                    const name = prompt("Name for this passkey", p.name);
                    if (name?.trim()) {
                      try {
                        await patch(`/auth/passkeys/${p.id}`, { name: name.trim() });
                        void load();
                      } catch (e) {
                        toast(errText(e), { error: true });
                      }
                    }
                  }}
                >
                  Rename
                </button>
                <button type="button" className="btn small danger" onClick={() => setDlg({ kind: "passkey-remove", p })}>
                  Remove
                </button>
              </li>
            ))}
          </ul>
        </div>
        {webauthn ? (
          <button type="button" className="btn small" onClick={() => setDlg({ kind: "passkey-add" })}>
            Add passkey
          </button>
        ) : (
          <span className="muted small">{isNative ? "Add passkeys from the calendar in a browser." : "This browser can't use passkeys."}</span>
        )}
      </div>

      <div className="sec-item">
        <div>
          <strong>Authenticator app</strong>
          <p className="muted small">6-digit codes from an app like 1Password, Google Authenticator or Authy.</p>
        </div>
        {st?.totp ? (
          <button type="button" className="btn small danger" onClick={() => setDlg({ kind: "totp-off" })}>
            Turn off
          </button>
        ) : (
          <button type="button" className="btn small" onClick={() => setDlg({ kind: "totp-start" })}>
            Set up
          </button>
        )}
      </div>

      {st?.enabled && (
        <div className="sec-item">
          <div>
            <strong>Recovery codes</strong>
            <p className="muted small">{st.recoveryCodesLeft} of 10 unused.</p>
          </div>
          <button type="button" className="btn small" onClick={() => setDlg({ kind: "codes-new" })}>
            Make new codes
          </button>
        </div>
      )}

      {dlg?.kind === "password" && <ChangePassword onClose={close} onDone={() => { close(); toast("Password changed. Other devices are signed out."); }} />}

      {dlg?.kind === "totp-start" && (
        <PasswordAsk
          title="Set up an authenticator app"
          text="Confirm your password to continue."
          confirm="Continue"
          onClose={close}
          onSubmit={async (pw) => {
            const r = await post<{ secret: string; uri: string }>("/auth/mfa/totp/setup", { password: pw });
            const qr = await QRCode.toDataURL(r.uri, { margin: 1, width: 220 });
            setDlg({ kind: "totp-confirm", ...r, qr });
          }}
        />
      )}
      {dlg?.kind === "totp-confirm" && (
        <Modal
          title="Scan with your authenticator app"
          onClose={close}
          footer={
            <>
              <button type="button" className="btn" onClick={close}>
                Cancel
              </button>
              <button type="submit" form="totp-form" className="btn primary">
                Turn on
              </button>
            </>
          }
        >
          <form
            id="totp-form"
            className="stack"
            onSubmit={async (e) => {
              e.preventDefault();
              setErr("");
              try {
                const r = await post<{ recoveryCodes?: string[] }>("/auth/mfa/totp/confirm", { code: code.replace(/\s/g, "") });
                toast("Authenticator app is on");
                showCodes(r.recoveryCodes);
              } catch (e) {
                setErr(errText(e));
              }
            }}
          >
            <img src={dlg.qr} alt="QR code for the authenticator app" width={220} height={220} className="qr" />
            <p className="muted small">
              Can't scan? Enter this key: <code className="secret" data-testid="totp-secret">{dlg.secret}</code>
            </p>
            <label>
              Code from the app
              <input value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" autoComplete="one-time-code" placeholder="123456" required autoFocus />
            </label>
            {err && <p className="error" role="alert">{err}</p>}
          </form>
        </Modal>
      )}
      {dlg?.kind === "totp-off" && (
        <PasswordAsk
          title="Turn off the authenticator app"
          text={st?.passkeys.length ? "Passkeys and recovery codes will still work." : "Two-step sign-in will be off unless you have a passkey."}
          confirm="Turn off"
          onClose={close}
          onSubmit={async (pw) => {
            await post("/auth/mfa/totp/disable", { password: pw });
            toast("Authenticator app turned off");
            close();
          }}
        />
      )}
      {dlg?.kind === "passkey-add" && (
        <PasswordAsk
          title="Add a passkey"
          text="Confirm your password, then follow your device's prompt."
          confirm="Add passkey"
          onClose={close}
          extra={
            <label>
              Name
              <input value={keyName} onChange={(e) => setKeyName(e.target.value)} placeholder="e.g. Laptop, iPhone" maxLength={100} />
            </label>
          }
          onSubmit={async (pw) => {
            const o = await post<{ challengeId: string; options: unknown }>("/auth/passkeys/register/options", { password: pw });
            const response = await startRegistration({ optionsJSON: o.options as never });
            const r = await post<{ recoveryCodes?: string[] }>("/auth/passkeys/register/verify", { challengeId: o.challengeId, name: keyName.trim() || guessDevice(), response });
            setKeyName("");
            toast("Passkey added");
            showCodes(r.recoveryCodes);
          }}
        />
      )}
      {dlg?.kind === "passkey-remove" && (
        <PasswordAsk
          title={`Remove “${dlg.p.name}”`}
          text="This passkey will no longer sign you in. Remove it from the device's password manager too."
          confirm="Remove"
          onClose={close}
          onSubmit={async (pw) => {
            await post(`/auth/passkeys/${dlg.p.id}/delete`, { password: pw });
            toast("Passkey removed");
            close();
          }}
        />
      )}
      {dlg?.kind === "codes-new" && (
        <PasswordAsk
          title="Make new recovery codes"
          text="Your old recovery codes will stop working."
          confirm="Make new codes"
          onClose={close}
          onSubmit={async (pw) => {
            const r = await post<{ recoveryCodes: string[] }>("/auth/recovery-codes", { password: pw });
            showCodes(r.recoveryCodes);
          }}
        />
      )}
      {dlg?.kind === "codes" && <RecoveryCodes codes={dlg.codes} onClose={close} />}
      <p className="muted small">
        Locked out? On the calendar server (with Docker, prefix <code>docker compose exec tcal</code>), <code>tcal reset-mfa</code> removes the second step and <code>tcal reset-password</code> sets a new password.
      </p>
      <button type="button" className="link small" onClick={onSignOut}>
        Sign out of this browser
      </button>
    </Section>
  );
}

function guessDevice(): string {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (/Mac/.test(ua)) return "Mac";
  if (/Android/.test(ua)) return "Android";
  if (/Linux/.test(ua)) return "Linux";
  if (/Windows/.test(ua)) return "Windows";
  return "Passkey";
}

function ChangePassword({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [cur, setCur] = useState("");
  const [next, setNext] = useState("");
  const [next2, setNext2] = useState("");
  const [err, setErr] = useState("");
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setErr("");
    if (next.length < 10) return setErr("The new password needs at least 10 characters.");
    if (next !== next2) return setErr("The new passwords don't match.");
    try {
      await post("/auth/password", { current: cur, next });
      onDone();
    } catch (e) {
      setErr(errText(e));
    }
  };
  return (
    <Modal
      title="Change password"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form="pw-form" className="btn primary">
            Change password
          </button>
        </>
      }
    >
      <form id="pw-form" className="stack" onSubmit={submit}>
        <input type="text" name="username" value="calendar" autoComplete="username" readOnly hidden />
        <label>
          Current password
          <input type="password" value={cur} onChange={(e) => setCur(e.target.value)} autoComplete="current-password" required autoFocus />
        </label>
        <label>
          New password
          <input type="password" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" minLength={10} required />
        </label>
        <label>
          New password again
          <input type="password" value={next2} onChange={(e) => setNext2(e.target.value)} autoComplete="new-password" minLength={10} required />
        </label>
        {err && <p className="error" role="alert">{err}</p>}
      </form>
    </Modal>
  );
}

// ---------- API tokens ----------

function TokensSection() {
  const toast = useToast();
  const [items, setItems] = useState<ApiToken[]>([]);
  const [name, setName] = useState("");
  const [scope, setScope] = useState<"read" | "read-write">("read-write");
  const [shown, setShown] = useState<string | null>(null);
  const load = useCallback(() => get<{ items: ApiToken[] }>("/tokens").then((r) => setItems(r.items)).catch((e) => toast(errText(e), { error: true })), [toast]);
  useEffect(() => void load(), [load]);

  const create = async (e: FormEvent) => {
    e.preventDefault();
    try {
      const r = await post<{ token: string }>("/tokens", { name: name.trim(), scope });
      setShown(r.token);
      setName("");
      void load();
    } catch (e) {
      toast(errText(e), { error: true });
    }
  };

  return (
    <Section title="API tokens" id="s-tokens">
      <p className="muted small">
        <strong>Claude:</strong> in claude.ai open Customize › Connectors › Add custom connector and enter <code>{location.origin}/mcp</code>. Claude then sends you here to sign in and
        allow it, and it shows up below. Tokens you create here are for Claude Code and other programs. A token can't change sign-in settings. Phones signed in to the app also appear here.</p>
      <ul className="settings-list">
        {items.map((t) => (
          <li key={t.id} className="row">
            <span className="grow">
              {t.name} <span className="badge">{t.kind === "device" ? "device" : t.scope}</span>
              <span className="muted small"> · created {fmt(t.createdAt)} · last used {fmt(t.lastUsedAt)}</span>
            </span>
            <button
              type="button"
              className="btn small danger"
              onClick={async () => {
                if (!confirm(`Revoke “${t.name}”? Anything using it stops working at once.`)) return;
                try {
                  await del(`/tokens/${t.id}`);
                  void load();
                } catch (e) {
                  toast(errText(e), { error: true });
                }
              }}
            >
              Revoke
            </button>
          </li>
        ))}
        {!items.length && <li className="muted small">No tokens yet.</li>}
      </ul>
      <form className="row wrap" onSubmit={create}>
        <input aria-label="Token name" placeholder="Name, e.g. Claude" value={name} onChange={(e) => setName(e.target.value)} required maxLength={100} />
        <select aria-label="Access" value={scope} onChange={(e) => setScope(e.target.value as "read" | "read-write")}>
          <option value="read-write">Read and change</option>
          <option value="read">Read only</option>
        </select>
        <button className="btn">Create token</button>
      </form>
      {shown && (
        <Modal
          title="New token"
          onClose={() => setShown(null)}
          footer={
            <>
              <button type="button" className="btn" onClick={() => void navigator.clipboard?.writeText(shown)}>
                Copy
              </button>
              <button type="button" className="btn primary" onClick={() => setShown(null)}>
                Done
              </button>
            </>
          }
        >
          <p>Copy it now; it won't be shown again. Send it as the header <code>Authorization: Bearer …</code>.</p>
          <code className="token" data-testid="new-token">{shown}</code>
          <div className="row">
            <code className="token grow">Bearer {shown}</code>
            <button type="button" className="btn small" onClick={() => void navigator.clipboard?.writeText(`Bearer ${shown}`)}>
              Copy header value
            </button>
          </div>
          <p className="small muted">
            Claude Code: <code>claude mcp add --transport http calendar {location.origin}/mcp --header "Authorization: Bearer …"</code>
          </p>
        </Modal>
      )}
    </Section>
  );
}

// ---------- import / export ----------

function ImportSection({ calendars, onImported }: { calendars: Calendar[]; onImported: () => void }) {
  const writable = calendars.filter((c) => !c.builtin);
  const [cal, setCal] = useState(writable[0]?.id ?? "");
  const [file, setFile] = useState<File | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  const run = async (e: FormEvent) => {
    e.preventDefault();
    if (!file) return;
    setBusy(true);
    setErr("");
    setResult(null);
    try {
      const text = await file.text();
      setResult(await api<ImportResult>("POST", `/import?calendarId=${encodeURIComponent(cal || writable[0]?.id)}`, text));
      onImported();
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const dropped = result ? Object.entries(result.dropped).filter(([, n]) => n > 0) : [];
  return (
    <Section title="Import and export" id="s-import">
      <p className="muted small">Bring events over from Google Calendar or iCloud with an .ics file. Importing the same file again updates events instead of duplicating them.</p>
      <form className="row wrap" onSubmit={run}>
        <input type="file" accept=".ics,text/calendar" aria-label=".ics file" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
        <select aria-label="Import into" value={cal} onChange={(e) => setCal(e.target.value)}>
          {writable.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
        <button className="btn" disabled={!file || busy}>
          {busy ? "Importing…" : "Import"}
        </button>
      </form>
      {err && <p className="error">{err}</p>}
      {result && (
        <p className="note" role="status">
          Added {result.added}, updated {result.updated}
          {result.skipped ? `, skipped ${result.skipped}` : ""}.{dropped.length ? ` Not imported: ${dropped.map(([k, n]) => `${n} ${k}`).join(", ")}.` : ""}
        </p>
      )}
      {isNative ? (
        <p className="muted small">To export everything as an .ics file, open the calendar in a browser.</p>
      ) : (
        <p>
          <a className="btn" href="/api/v1/export.ics" download="calendar.ics">
            Export everything (.ics)
          </a>
        </p>
      )}
    </Section>
  );
}

// ---------- history ----------

function HistorySection({ onReverted }: { onReverted: () => void }) {
  const toast = useToast();
  const [items, setItems] = useState<HistoryEntry[]>([]);
  const [limit, setLimit] = useState(20);
  const load = useCallback(() => get<{ items: HistoryEntry[] }>(`/history?limit=${limit}`).then((r) => setItems(r.items)).catch(() => {}), [limit]);
  useEffect(() => void load(), [load]);
  return (
    <Section title="History" id="s-history">
      <p className="muted small">Every change, by you or by Claude. Revert puts things back the way they were before that change.</p>
      <ul className="settings-list history">
        {items.map((h) => (
          <li key={h.id} className="row">
            <span className="grow">
              {h.summary}
              <span className="muted small">
                {" "}
                · {fmt(h.time)} · {h.client}
              </span>
            </span>
            <button
              type="button"
              className="btn small"
              onClick={async () => {
                try {
                  await post(`/history/${h.id}/revert`);
                  toast("Reverted");
                  void load();
                  onReverted();
                } catch (e) {
                  toast(errText(e), { error: true });
                }
              }}
            >
              Revert
            </button>
          </li>
        ))}
        {!items.length && <li className="muted small">No changes yet.</li>}
      </ul>
      {items.length >= limit && limit < 200 && (
        <button type="button" className="link" onClick={() => setLimit(Math.min(200, limit + 30))}>
          Show more
        </button>
      )}
    </Section>
  );
}
