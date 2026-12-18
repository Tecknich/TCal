import { useCallback, useEffect, useRef, useState } from "react";
import { type Calendar, configureApi, get, post, setUnauthorizedHandler } from "./api";
import { Login, Setup } from "./Auth";
import { ChromeMock } from "./ChromeMock";
import { mockChrome, onChromeAction, setChrome } from "./chrome";
import { ConnectServer, Welcome } from "./Connect";
import { BirthdayDialog, BirthdaysPage } from "./Birthdays";
import { CalendarPage } from "./CalendarPage";
import { type PairingLink, appMode, isNative, onPairing, onResume, saveToken, syncNow, syncReminders, takePairing } from "./native";
import { SettingsPage } from "./Settings";
import { ToastProvider, errText } from "./ui";

type Tab = "calendar" | "birthdays" | "settings";
const tabFromHash = (): Tab => {
  const h = location.hash.replace(/^#\/?/, "");
  return h === "birthdays" || h === "settings" ? h : "calendar";
};

type Status = "loading" | "welcome" | "connect" | "reauth" | "setup" | "login" | "in" | { error: string } | { pairing: PairingLink };

export function App() {
  return (
    <ToastProvider>
      <Root />
    </ToastProvider>
  );
}

function Root() {
  const [status, setStatus] = useState<Status>("loading");

  const check = useCallback(async () => {
    // Opened from the pairing QR code (made in Settings on the web).
    const pairing = takePairing();
    if (pairing) return setStatus({ pairing });
    if (isNative && appMode() === null) return setStatus("welcome");
    try {
      const s = await get<{ setupRequired: boolean; authenticated: boolean }>("/auth/status");
      setStatus(s.setupRequired ? "setup" : s.authenticated ? "in" : "login");
    } catch (e) {
      setStatus({ error: errText(e) });
    }
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => setStatus((s) => (s === "in" ? "login" : s)));
    void check();
    return onPairing(() => void check());
  }, [check]);

  // Signing in to approve a connection (e.g. Claude): go back to the approval page afterwards.
  useEffect(() => {
    if (status !== "in") return;
    const back = new URLSearchParams(location.search).get("continue");
    if (back && /^\/oauth\/authorize\?/.test(back)) location.replace(back);
  }, [status]);

  if (status === "loading") return <div className="splash" aria-busy="true" />;
  if (typeof status === "object" && "pairing" in status)
    return <ConnectServer key={status.pairing.code} pairing={status.pairing} onDone={() => void check()} onCancel={() => void check()} />;
  if (typeof status === "object")
    return (
      <main className="auth">
        <div className="auth-card">
          <h1>Can't reach the calendar</h1>
          <p className="error">{status.error}</p>
          <button className="btn primary" onClick={() => void check()}>
            Try again
          </button>
        </div>
      </main>
    );
  if (status === "welcome") return <Welcome onLocal={() => void check()} onServer={() => setStatus("connect")} />;
  if (status === "connect" || status === "reauth")
    return <ConnectServer reauth={status === "reauth"} onDone={() => void check()} onCancel={() => void check()} />;
  if (status === "setup") return <Setup onDone={() => setStatus("in")} />;
  if (status === "login") return <Login onDone={() => setStatus("in")} />;
  return <Main onSignOut={() => setStatus("login")} onConnect={() => setStatus("connect")} onReauth={() => setStatus("reauth")} />;
}

function Main({ onSignOut, onConnect, onReauth }: { onSignOut: () => void; onConnect: () => void; onReauth: () => void }) {
  const [tab, setTab] = useState<Tab>(tabFromHash);
  const [calendars, setCalendars] = useState<Calendar[] | null>(null);
  const [zone, setZone] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [birthday, setBirthday] = useState<{ id: string | null } | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const cursor = useRef<number | null>(null);

  const loadCalendars = useCallback(() => get<{ items: Calendar[] }>("/calendars").then((r) => setCalendars(r.items)), []);
  const loadZone = useCallback(() => get<{ timezone: string }>("/settings").then((r) => setZone(r.timezone)), []);
  const bump = useCallback(() => setRefreshKey((k) => k + 1), []);

  useEffect(() => {
    void loadCalendars();
    void loadZone();
  }, [loadCalendars, loadZone]);

  // iPhone app: send changes to the server soon after they're made, show
  // changes that come from the server, and keep the phone's reminder
  // notifications in step with the calendar.
  useEffect(() => {
    if (appMode() === null) return;
    configureApi({
      afterWrite: () => {
        void syncReminders();
        void syncNow();
      },
    });
    void syncReminders();
    const off = onResume(() => void syncReminders());
    let offSync = () => {};
    let stop = false;
    if (appMode() === "sync")
      void import("./local/sync").then((m) => {
        if (stop) return;
        offSync = m.onSyncedChanges(() => {
          void loadCalendars();
          void loadZone();
          bump();
          void syncReminders();
        });
      });
    return () => {
      stop = true;
      off();
      offSync();
      configureApi({ afterWrite: () => {} });
    };
  }, [bump, loadCalendars, loadZone]);

  useEffect(() => {
    const on = () => {
      setTab(tabFromHash());
      setSidebarOpen(false);
    };
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);

  // Pick up changes made elsewhere (another device, or Claude): poll the change feed.
  useEffect(() => {
    let stop = false;
    const poll = async () => {
      if (document.hidden) return;
      try {
        const r = await get<{
          cursor: number;
          events: string[];
          birthdays: string[];
          calendars: string[];
        }>(`/changes?since=${cursor.current ?? 0}`);
        const first = cursor.current === null;
        cursor.current = r.cursor;
        if (stop || first) return;
        if (r.calendars.length) void loadCalendars();
        if (r.events.length || r.birthdays.length || r.calendars.length) {
          bump();
          void syncReminders();
        }
      } catch {
        /* offline or signed out; try again later */
      }
    };
    void poll();
    const t = setInterval(poll, 30_000);
    document.addEventListener("visibilitychange", poll);
    return () => {
      stop = true;
      clearInterval(t);
      document.removeEventListener("visibilitychange", poll);
    };
  }, [bump, loadCalendars]);

  const signOut = async () => {
    try {
      await post("/auth/logout");
    } finally {
      await saveToken(null);
      onSignOut();
    }
  };

  const go = (t: Tab) => {
    location.hash = `#/${t}`;
  };

  // iPhone app: the native tab bar follows the page, and its taps come back here.
  useEffect(() => setChrome({ visible: true, tab }), [tab]);
  useEffect(() => () => setChrome({ visible: false }), []);
  useEffect(
    () =>
      onChromeAction((a) => {
        if (a.action === "tab") go(a.tab);
        else if (a.action === "create" && tabFromHash() === "birthdays") setBirthday({ id: null });
      }),
    [],
  );

  if (!calendars || !zone) return <div className="splash" aria-busy="true" />;

  return (
    <div className={`app tab-${tab}`}>
      <header className="topbar">
        {tab === "calendar" && (
          <button type="button" className="icon-btn menu" aria-label="Calendars" onClick={() => setSidebarOpen(!sidebarOpen)}>
            ☰
          </button>
        )}
        <a className="brand" href="#/calendar">
          <img src="/icon.svg" alt="" width={28} height={28} />
          <span>Calendar</span>
        </a>
        <nav className="tabs" aria-label="Main">
          {(["calendar", "birthdays", "settings"] as Tab[]).map((t) => (
            <a key={t} href={`#/${t}`} className={tab === t ? "on" : ""} aria-current={tab === t ? "page" : undefined} onClick={() => go(t)}>
              <span className="tab-icon" aria-hidden="true">
                {t === "calendar" ? "📅" : t === "birthdays" ? "🎂" : "⚙️"}
              </span>
              <span>{t[0].toUpperCase() + t.slice(1)}</span>
            </a>
          ))}
        </nav>
      </header>
      <main className="content">
        {tab === "calendar" && (
          <CalendarPage
            zone={zone}
            calendars={calendars}
            refreshKey={refreshKey}
            onCalendarsChanged={() => void loadCalendars()}
            onVisibility={(id, visible) => setCalendars((cs) => cs && cs.map((c) => (c.id === id ? { ...c, visible } : c)))}
            onOpenBirthday={(id) => setBirthday({ id })}
            sidebarOpen={sidebarOpen}
            setSidebarOpen={setSidebarOpen}
          />
        )}
        {tab === "birthdays" && <BirthdaysPage refreshKey={refreshKey} onOpen={(id) => setBirthday({ id })} />}
        {tab === "settings" && (
          <SettingsPage
            calendars={calendars}
            zone={zone}
            onCalendarsChanged={() => void loadCalendars()}
            onZoneChanged={() => {
              void loadZone();
              bump();
            }}
            onSignOut={() => void signOut()}
            onConnect={onConnect}
            onReauth={onReauth}
            onDataChanged={bump}
          />
        )}
      </main>
      {mockChrome() && <ChromeMock />}
      {birthday && (
        <BirthdayDialog
          id={birthday.id}
          onClose={() => setBirthday(null)}
          onSaved={() => {
            setBirthday(null);
            bump();
          }}
        />
      )}
    </div>
  );
}
