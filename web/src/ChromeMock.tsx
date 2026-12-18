// Dev server only: a stand-in for the iPhone app's native Liquid Glass bars
// (ios/App/App/GlassChrome.swift), so the iPhone layout can be checked in a
// browser. Turn it on with localStorage tcal.chrome = "mock" and tcal.mode set.
import { useEffect, useState } from "react";
import { type ChromeState, type ChromeTab, chromeAction, onChromeState } from "./chrome";

const TABS: [ChromeTab, string, string][] = [
  ["calendar", "Calendar", "📅"],
  ["birthdays", "Birthdays", "🎁"],
  ["settings", "Settings", "⚙️"],
];

export function ChromeMock() {
  const [s, setS] = useState<ChromeState | null>(null);
  useEffect(() => onChromeState(setS), []);
  if (!s?.visible) return null;
  return (
    <div className="chrome-mock" aria-hidden="true">
      {s.tab === "calendar" && (
        <div className="cm-top">
          <button type="button" className="cm-glass" onClick={() => chromeAction({ action: "today" })}>
            Today
          </button>
          <span className="cm-glass cm-group">
            <button type="button" onClick={() => chromeAction({ action: "view", view: s.view === "dayGridMonth" ? "listWeek" : "dayGridMonth" })}>
              ▦
            </button>
            <button type="button" onClick={() => chromeAction({ action: "search" })}>
              ⌕
            </button>
            <button type="button" onClick={() => chromeAction({ action: "calendars" })}>
              ☰
            </button>
          </span>
        </div>
      )}
      <div className="cm-bottom">
        <span className="cm-glass cm-tabs">
          {TABS.map(([t, label, icon]) => (
            <button key={t} type="button" className={s.tab === t ? "on" : ""} onClick={() => chromeAction({ action: "tab", tab: t })}>
              <span>{icon}</span>
              <small>{label}</small>
            </button>
          ))}
        </span>
        {s.tab !== "settings" && (
          <button type="button" className="cm-glass cm-plus" onClick={() => chromeAction({ action: "create" })}>
            +
          </button>
        )}
      </div>
    </div>
  );
}
