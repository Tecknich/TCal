// iPhone app: first-launch choice (on this phone or on a server), and moving
// the phone's calendars to a server when the user connects one later.
import { type FormEvent, useEffect, useState } from "react";
import { type Birthday, type Calendar, type LoginReply, get, post } from "./api";
import { AuthCard, Login, ServerSetup, Setup } from "./Auth";
import { type PairingLink, appMode, deviceName, saveToken, serverUrl, setServer, talkToServer, useLocal, useOwnCalendar, useSync } from "./native";
import { errText } from "./ui";

export function Welcome({ onLocal, onServer }: { onLocal: () => void; onServer: () => void }) {
  return (
    <AuthCard title="Welcome to Calendar">
      <p className="muted">Keep your calendar on this iPhone, or connect to a TCal server you host to use it on the web and with Claude too.</p>
      <button
        type="button"
        className="btn primary"
        onClick={() => {
          useLocal();
          onLocal();
        }}
      >
        Use on this iPhone
      </button>
      <button type="button" className="btn" onClick={onServer}>
        Connect to a server
      </button>
      <p className="muted small">You can connect to a server later from Settings, and bring this phone's calendars with you.</p>
    </AuthCard>
  );
}

type Step =
  | { kind: "address" }
  | { kind: "checking" }
  | { kind: "setup" }
  | { kind: "login" }
  | { kind: "code" }
  | { kind: "merge" }
  | { kind: "error"; message: string };

/**
 * Connects to a server: address, then sign-in (or first-time setup), then, if
 * this phone already has a calendar, the choice of what to move to the server.
 * With reauth, signs in again to the server this phone already syncs with.
 */
export function ConnectServer({
  onDone,
  onCancel,
  reauth: reauthAsked = false,
  pairing,
}: {
  onDone: () => void;
  onCancel: () => void;
  reauth?: boolean;
  /** From the pairing QR code: sign in with its one-time code, no password. */
  pairing?: PairingLink | null;
}) {
  const [step, setStep] = useState<Step>({ kind: reauthAsked || pairing ? "checking" : "address" });
  const fromLocal = appMode() === "local";
  // Already syncing with this server: just a new sign-in, nothing to merge.
  const reauth = reauthAsked || (appMode() === "sync" && !!pairing && serverUrl() === pairing.server);

  const cancel = () => {
    if (appMode() !== null) useOwnCalendar();
    onCancel();
  };

  useEffect(() => {
    if (pairing) void pairWith(pairing);
    else if (reauth) void afterAddress();
  }, []);

  const pairWith = async (p: PairingLink) => {
    try {
      if (appMode() === "sync" && serverUrl() !== p.server)
        throw new Error(`This iPhone already syncs with ${new URL(serverUrl() ?? "https://server").host}. Disconnect from it in Settings first.`);
      await setServer(p.server);
      talkToServer();
      await redeem(p.code);
      await afterSignIn();
    } catch (e) {
      setStep({ kind: "error", message: errText(e) });
    }
  };

  const afterAddress = async () => {
    setStep({ kind: "checking" });
    // Talk to the server for sign-in, while the phone's own calendar stays as it is.
    talkToServer();
    try {
      const s = await get<{ setupRequired: boolean }>("/auth/status");
      setStep({ kind: s.setupRequired ? "setup" : "login" });
    } catch (e) {
      setStep({ kind: "error", message: errText(e) });
    }
  };

  const afterSignIn = async () => {
    if (!reauth) {
      if (fromLocal && (await phoneHasData())) return setStep({ kind: "merge" });
      // Start from an empty copy; the first sync fills it from the server.
      await eraseLocal();
    }
    useSync();
    onDone();
  };

  const back = (
    <button type="button" className="link" onClick={cancel}>
      {appMode() !== null ? "Cancel, keep using this iPhone" : "Back"}
    </button>
  );

  switch (step.kind) {
    case "address":
      return (
        <>
          <ServerSetup onDone={() => void afterAddress()} />
          <div className="auth-under">{back}</div>
        </>
      );
    case "checking":
      return <div className="splash" aria-busy="true" />;
    case "error":
      return (
        <AuthCard title="Can't reach the server">
          <p className="error">{step.message}</p>
          <button className="btn primary" onClick={() => setStep({ kind: "address" })}>
            Try again
          </button>
          {back}
        </AuthCard>
      );
    case "setup":
      return <Setup onDone={() => void afterSignIn()} />;
    case "login":
      return (
        <>
          <Login onDone={() => void afterSignIn()} />
          <div className="auth-under">
            <button type="button" className="link" onClick={() => setStep({ kind: "code" })}>
              Use a pairing code instead
            </button>
            {back}
          </div>
        </>
      );
    case "code":
      return (
        <>
          <PairingCode onDone={() => void afterSignIn()} />
          <div className="auth-under">
            <button type="button" className="link" onClick={() => setStep({ kind: "login" })}>
              Use the password instead
            </button>
            {back}
          </div>
        </>
      );
    case "merge":
      return <MergeToServer onDone={onDone} />;
  }
}

// ---------- pairing code ----------

/** Trades a one-time pairing code (made in Settings on the web) for this phone's device token. */
async function redeem(code: string) {
  const r = await post<LoginReply>("/auth/pair", { code: code.trim(), deviceName: deviceName() });
  if (!r.token) throw new Error("the server didn't send a sign-in for this phone");
  await saveToken(r.token);
}

function PairingCode({ onDone }: { onDone: () => void }) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setErr("");
    setBusy(true);
    try {
      await redeem(code);
      onDone();
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <AuthCard title="Pair this iPhone">
      <p className="muted">
        In a browser, open the calendar, go to <strong>Settings › iPhone app</strong> and choose <strong>Add an iPhone</strong>. Enter the code it shows here,
        or point the Camera at its QR code instead.
      </p>
      <form onSubmit={submit} className="stack">
        <label>
          Pairing code
          <input
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder="ABCDE-FGHJK"
            autoCapitalize="characters"
            autoCorrect="off"
            spellCheck={false}
            autoComplete="one-time-code"
            required
            autoFocus
          />
        </label>
        {err && (
          <p className="error" role="alert">
            {err}
          </p>
        )}
        <button className="btn primary" disabled={busy}>
          {busy ? "Pairing…" : "Pair"}
        </button>
      </form>
    </AuthCard>
  );
}

// ---------- moving the phone's calendar to the server ----------

// The phone's own calendar engine is loaded only when it's needed.
const backend = () => import("./local/backend");
const eraseLocal = async () => (await backend()).eraseLocal();

const local = async <T,>(method: string, path: string, body?: unknown): Promise<T> => {
  const r = await (await backend()).localRequest(method, `/api/v1${path}`, body);
  if (r.status !== 200) throw new Error((r.data as { error?: { message?: string } })?.error?.message ?? "the phone's calendar couldn't be read");
  return r.data as T;
};

const countEvents = (ics: string) => (ics.match(/^BEGIN:VEVENT/gm) ?? []).length;

async function phoneHasData(): Promise<boolean> {
  const { items: cals } = await local<{ items: Calendar[] }>("GET", "/calendars");
  for (const c of cals.filter((c) => !c.builtin)) if (countEvents(await local<string>("GET", `/export.ics?calendar=${encodeURIComponent(c.id)}`))) return true;
  const { items: bdays } = await local<{ items: Birthday[] }>("GET", "/birthdays");
  return bdays.length > 0;
}

interface PhoneCalendar {
  cal: Calendar;
  ics: string;
  events: number;
  /** "new", "skip", or a server calendar id. */
  target: string;
}

const sameBirthday = (a: Birthday, b: Birthday) => a.name.trim().toLowerCase() === b.name.trim().toLowerCase() && a.month === b.month && a.day === b.day;

function MergeToServer({ onDone }: { onDone: () => void }) {
  const [phone, setPhone] = useState<PhoneCalendar[] | null>(null);
  const [server, setServerCals] = useState<Calendar[]>([]);
  const [bdays, setBdays] = useState<{ all: Birthday[]; fresh: Birthday[] }>({
    all: [],
    fresh: [],
  });
  const [moveBdays, setMoveBdays] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  useEffect(() => {
    void (async () => {
      try {
        const serverCals = (await get<{ items: Calendar[] }>("/calendars")).items.filter((c) => !c.builtin);
        const { items: cals } = await local<{ items: Calendar[] }>("GET", "/calendars");
        const list: PhoneCalendar[] = [];
        for (const cal of cals.filter((c) => !c.builtin)) {
          const ics = await local<string>("GET", `/export.ics?calendar=${encodeURIComponent(cal.id)}`);
          const events = countEvents(ics);
          if (!events) continue;
          const match = serverCals.find((s) => s.name.trim().toLowerCase() === cal.name.trim().toLowerCase());
          list.push({ cal, ics, events, target: match?.id ?? "new" });
        }
        const phoneB = (await local<{ items: Birthday[] }>("GET", "/birthdays")).items;
        const serverB = (await get<{ items: Birthday[] }>("/birthdays")).items;
        setServerCals(serverCals);
        setPhone(list);
        setBdays({
          all: phoneB,
          fresh: phoneB.filter((b) => !serverB.some((s) => sameBirthday(s, b))),
        });
      } catch (e) {
        setErr(errText(e));
        setPhone([]);
      }
    })();
  }, []);

  const setTarget = (id: string, target: string) => setPhone((p) => p && p.map((x) => (x.cal.id === id ? { ...x, target } : x)));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!phone) return;
    setErr("");
    setBusy(true);
    try {
      for (const p of phone) {
        if (p.target === "skip") continue;
        let target = p.target;
        if (target === "new")
          target = (
            await post<Calendar>("/calendars", {
              name: p.cal.name,
              color: p.cal.color,
            })
          ).id;
        await post(`/import?calendarId=${encodeURIComponent(target)}`, p.ics);
      }
      if (moveBdays)
        for (const b of bdays.fresh)
          await post("/birthdays", {
            name: b.name,
            month: b.month,
            day: b.day,
            year: b.year,
            notes: b.notes,
            reminder: b.reminder,
          });
      // The phone now keeps a synced copy of the server's calendar instead.
      await eraseLocal();
      useSync();
      onDone();
    } catch (e) {
      setErr(`${errText(e)}. Nothing was removed from this iPhone; you can try again.`);
    } finally {
      setBusy(false);
    }
  };

  if (!phone) return <div className="splash" aria-busy="true" />;

  return (
    <AuthCard title="Bring your calendar">
      <p className="muted">
        This iPhone already has a calendar. Choose what to move to <strong>{new URL(serverUrl() ?? "https://server").host}</strong>. After the move, this iPhone
        keeps a copy of everything on the server, works offline, and syncs both ways.
      </p>
      <form onSubmit={submit} className="stack">
        {phone.map((p) => (
          <label key={p.cal.id}>
            <span>
              <span className="dot" style={{ background: p.cal.color }} /> {p.cal.name} · {p.events} {p.events === 1 ? "event" : "events"}
            </span>
            <select value={p.target} onChange={(e) => setTarget(p.cal.id, e.target.value)}>
              <option value="new">Add as a new calendar "{p.cal.name}"</option>
              {server.map((s) => (
                <option key={s.id} value={s.id}>
                  Merge into "{s.name}"
                </option>
              ))}
              <option value="skip">Don't move (it will be removed from this iPhone)</option>
            </select>
          </label>
        ))}
        {bdays.all.length > 0 && (
          <label className="check">
            <input type="checkbox" checked={moveBdays} onChange={(e) => setMoveBdays(e.target.checked)} />
            <span>
              Add {bdays.fresh.length} {bdays.fresh.length === 1 ? "birthday" : "birthdays"} to the server
              {bdays.all.length > bdays.fresh.length ? ` (${bdays.all.length - bdays.fresh.length} already there)` : ""}
            </span>
          </label>
        )}
        {err && (
          <p className="error" role="alert">
            {err}
          </p>
        )}
        <button className="btn primary" disabled={busy}>
          {busy ? "Moving…" : "Move and connect"}
        </button>
      </form>
    </AuthCard>
  );
}
