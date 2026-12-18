// The iPhone app's native Liquid Glass bars (ios/App/App/GlassChrome.swift).
//
// On iPhone the tab bar, the create button and the calendar's top buttons are
// native SwiftUI controls drawn over this page. The page tells them what to
// show (setChrome) and they send taps back as "tcal-chrome" window events
// (onChromeAction). In a browser there is no native side and nothing changes.
import type { ViewName } from "./CalendarPage";

export type ChromeTab = "calendar" | "birthdays" | "settings";
/** The app's light or dark look: the phone's setting, or always one of them. */
export type Appearance = "system" | "light" | "dark";

export interface ChromeState {
  /** Bars shown: false on the sign-in screens and while a sheet is open. */
  visible: boolean;
  tab: ChromeTab;
  view: ViewName;
  appearance: Appearance;
}

export type ChromeAction =
  | { action: "tab"; tab: ChromeTab }
  | { action: "view"; view: ViewName }
  | { action: "today" }
  | { action: "create" }
  | { action: "search" }
  | { action: "calendars" };

interface MessageHandler {
  postMessage(message: unknown): void;
}
const handler = () => (window as unknown as { webkit?: { messageHandlers?: { tcalChrome?: MessageHandler } } }).webkit?.messageHandlers?.tcalChrome;

/** A stand-in for the native bars in the dev server (localStorage tcal.chrome = "mock"), to check the layout in a browser. */
export const mockChrome = () => import.meta.env.DEV && localStorage.getItem("tcal.chrome") === "mock";

/** Whether native bars draw over this page (the iPhone app). */
export const hasNativeChrome = () => !!handler() || mockChrome();

const APPEARANCE_KEY = "tcal.appearance";
const savedAppearance = (): Appearance => {
  const a = localStorage.getItem(APPEARANCE_KEY);
  return a === "light" || a === "dark" ? a : "system";
};
const state: ChromeState = { visible: false, tab: "calendar", view: "listWeek", appearance: savedAppearance() };
let sheets = 0;
const listeners = new Set<(s: ChromeState) => void>();

function send() {
  const s = { ...state, visible: state.visible && sheets === 0 };
  handler()?.postMessage(s);
  for (const fn of listeners) fn(s);
}

export function setChrome(s: Partial<ChromeState>) {
  Object.assign(state, s);
  send();
}

/** A sheet (dialog) opened or closed: the bars hide while one is open. */
export function sheetOpened(): () => void {
  sheets++;
  send();
  let closed = false;
  return () => {
    if (closed) return;
    closed = true;
    sheets--;
    send();
  };
}

/** For the dev stand-in: the state the native bars would show. */
export function onChromeState(fn: (s: ChromeState) => void): () => void {
  listeners.add(fn);
  fn({ ...state, visible: state.visible && sheets === 0 });
  return () => listeners.delete(fn);
}

/** Calls fn for each tap on the native bars. Returns an unsubscribe function. */
export function onChromeAction(fn: (a: ChromeAction) => void): () => void {
  const on = (e: Event) => fn((e as CustomEvent<ChromeAction>).detail);
  window.addEventListener("tcal-chrome", on);
  return () => window.removeEventListener("tcal-chrome", on);
}

/** What a tap on a native bar sends (used by the dev stand-in). */
export function chromeAction(a: ChromeAction) {
  window.dispatchEvent(new CustomEvent("tcal-chrome", { detail: a }));
}

export const appearance = () => state.appearance;

/** Sets the app's look. The native side applies it to the whole app, the page included. */
export function setAppearance(a: Appearance) {
  if (a === "system") localStorage.removeItem(APPEARANCE_KEY);
  else localStorage.setItem(APPEARANCE_KEY, a);
  setChrome({ appearance: a });
}

/** Marks the page for the iPhone layout (styles in ios.css). Call once at start. */
export function applyIosLayout(on: boolean) {
  const root = document.documentElement;
  root.classList.toggle("ios", on);
  if (!on) return;
  root.classList.toggle("native-chrome", hasNativeChrome());
  send(); // the saved appearance, before anything is drawn
  // With the keyboard up, WebKit scrolls the whole page to show the focused
  // field, which slides sheets under the status bar. Keep the page still and
  // size sheets to the visible area above the keyboard instead (--vvh).
  const vv = window.visualViewport;
  if (!vv) return;
  const fit = () => {
    root.style.setProperty("--vvh", `${Math.round(vv.height)}px`);
    root.classList.toggle("keyboard", vv.height < window.innerHeight - 120);
    if (window.scrollY || window.scrollX) window.scrollTo(0, 0);
  };
  vv.addEventListener("resize", fit);
  vv.addEventListener("scroll", fit);
  window.addEventListener("scroll", fit);
  document.addEventListener("focusin", (e) => {
    fit();
    setTimeout(() => {
      fit();
      (e.target as HTMLElement | null)?.scrollIntoView?.({ block: "nearest" });
    }, 350);
  });
  fit();
}
