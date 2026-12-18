import { useCallback, useEffect, useRef, useState } from "react";
import { type Calendar, configureApi, get, post, setUnauthorizedHandler } from "./api";
import { Login, ServerLine, ServerSetup, Setup } from "./Auth";
import { BirthdayDialog, BirthdaysPage } from "./Birthdays";
import { CalendarPage } from "./CalendarPage";
import { isNative, onResume, saveToken, serverUrl, syncReminders } from "./native";
import { SettingsPage } from "./Settings";
import { ToastProvider, errText } from "./ui";

type Tab = "calendar" | "birthdays" | "settings";
const tabFromHash = (): Tab => {
  const h = location.hash.replace(/^#\/?/, "");
  return h === "birthdays" || h === "settings" ? h : "calendar";
};

type Status = "loading" | "server" | "setup" | "login" | "in" | { error: string };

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
    if (isNative && !serverUrl()) return setStatus("server");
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
  }, [check]);

  // Signing in to approve a connection (e.g. Claude): go back to the approval page afterwards.
  useEffect(() => {
    if (status !== "in") return;
    const back = new URLSearchParams(location.search).get("continue");
    if (back && /^\/oauth\/authorize\?/.test(back)) location.replace(back);
  }, [status]);

  if (status === "loading") return <div className="splash" aria-busy="true" />;
  if (typeof status === "object")
    return (
      <main className="auth">
        <div className="auth-card">
          <h1>Can't reach the calendar</h1>
          <p className="error">{status.error}</p>
          <button className="btn primary" onClick={() => void check()}>
            Try again
          </button>
          {isNative && <ServerLine />}
        </div>
      </main>
    );
  if (status === "server") return <ServerSetup onDone={() => void check()} />;
  if (status === "setup") return <Setup onDone={() => setStatus("in")} />;
  if (status === "login") return <Login onDone={() => setStatus("in")} />;
  return <Main onSignOut={() => setStatus("login")} />;
}

function Main({ onSignOut }: { onSignOut: () => void }) {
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

  // iPhone app: keep the phone's reminder notifications in step with the server.
  useEffect(() => {
    if (!isNative) return;
    configureApi({ afterWrite: () => void syncReminders() });
    void syncReminders();
    const off = onResume(() => void syncReminders());
    return () => {
      off();
      configureApi({ afterWrite: () => {} });
    };
  }, []);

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
        const r = await get<{ cursor: number; events: string[]; birthdays: string[]; calendars: string[] }>(`/changes?since=${cursor.current ?? 0}`);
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
            onDataChanged={bump}
          />
        )}
      </main>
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
