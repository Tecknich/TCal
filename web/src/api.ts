// Thin client for the server's REST API (/api/v1). The browser signs in with
// an HTTP-only cookie, so nothing secret is kept in JavaScript. The iPhone app
// (see native.ts) instead calls the server by its full address with a device
// token kept in the Keychain.

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Called when any request comes back 401, so the app can show the sign-in screen. */
let onUnauthorized: () => void = () => {};
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn;
}

/** Where requests go and how they sign in: "" and no token means this site, with its cookie. */
const conn: { local: boolean; base: string; token: string | null; onTokenRejected: () => void; afterWrite: () => void } = {
  /** Standalone iPhone app: requests are answered on the phone (local/backend.ts). */
  local: false,
  base: "",
  token: null,
  onTokenRejected: () => {},
  afterWrite: () => {},
};
export function configureApi(c: Partial<typeof conn>) {
  Object.assign(conn, c);
}
export const apiUrl = (path: string) => `${conn.base}/api/v1${path}`;

let writeTimer: ReturnType<typeof setTimeout> | undefined;

export async function api<T>(method: string, path: string, body?: unknown, opts: { quiet401?: boolean } = {}): Promise<T> {
  if (conn.local) {
    const { localRequest } = await import("./local/backend");
    const r = await localRequest(method, `/api/v1${path}`, body);
    return finish<T>(method, r.status, r.data, opts);
  }
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = typeof body === "string" ? "text/calendar" : "application/json";
  if (conn.token) headers.authorization = `Bearer ${conn.token}`;
  const res = await fetch(apiUrl(path), {
    method,
    credentials: conn.base ? "omit" : "same-origin",
    headers,
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return finish<T>(method, res.status, data, opts);
}

function finish<T>(method: string, status: number, data: unknown, opts: { quiet401?: boolean }): T {
  if (status < 200 || status >= 300) {
    const err = (data as { error?: { code: string; message: string } } | null)?.error;
    if (status === 401 && conn.token) conn.onTokenRejected();
    if (status === 401 && !opts.quiet401) onUnauthorized();
    if (status === 429) throw new ApiError(429, "rate_limited", "Too many tries. Wait a few minutes and try again.");
    throw new ApiError(status, err?.code ?? "error", err?.message ?? `request failed (${status})`);
  }
  if (method !== "GET") {
    clearTimeout(writeTimer);
    writeTimer = setTimeout(() => conn.afterWrite(), 1500);
  }
  return data as T;
}

export const get = <T>(path: string) => api<T>("GET", path);
export const post = <T>(path: string, body: unknown = {}) => api<T>("POST", path, body);
export const patch = <T>(path: string, body: unknown) => api<T>("PATCH", path, body);
export const del = <T>(path: string) => api<T>("DELETE", path);

export const qs = (params: Record<string, string | number | undefined | null>) => {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") u.set(k, String(v));
  const s = u.toString();
  return s ? `?${s}` : "";
};

// ---------- types (mirror server/src/http/schemas.ts) ----------

export interface Calendar {
  id: string;
  name: string;
  color: string;
  visible: boolean;
  sortOrder: number;
  builtin: boolean;
}

export interface EventOccurrence {
  id: string;
  kind: "event";
  eventId: string;
  calendarId: string;
  title: string;
  location: string;
  notes: string;
  allDay: boolean;
  start: string;
  end: string;
  startLocal: string | null;
  endLocal: string | null;
  timezone: string;
  recurring: boolean;
  rrule: string | null;
  occurrence: string | null;
  modified: boolean;
  reminders: number[];
}

export interface BirthdayOccurrence {
  id: string;
  kind: "birthday";
  birthdayId: string;
  calendarId: "birthdays";
  title: string;
  name: string;
  allDay: true;
  start: string;
  end: string;
  age: number | null;
}

export interface HolidayOccurrence {
  id: string;
  kind: "holiday";
  calendarId: "holidays";
  title: string;
  /** federal: a US federal holiday; observance: marked but not a day off. */
  holidayType: "federal" | "observance";
  observed: boolean;
  allDay: true;
  start: string;
  end: string;
}

export type Occurrence = EventOccurrence | BirthdayOccurrence | HolidayOccurrence;

export interface EventDetail {
  id: string;
  calendarId: string;
  title: string;
  location: string;
  notes: string;
  allDay: boolean;
  start: string;
  end: string;
  startLocal: string | null;
  endLocal: string | null;
  timezone: string;
  rrule: string | null;
  reminders: number[];
}

export interface EventInput {
  calendarId?: string;
  title?: string;
  location?: string;
  notes?: string;
  allDay?: boolean;
  start?: string;
  end?: string;
  timezone?: string;
  rrule?: string | null;
  reminders?: number[];
}

export type Scope = "this" | "following" | "all";

export interface BirthdayReminder {
  daysBefore: number;
  time: string;
}

export interface Birthday {
  id: string;
  name: string;
  month: number;
  day: number;
  year: number | null;
  notes: string;
  reminder: BirthdayReminder | null;
  nextDate: string;
  daysUntil: number;
  turns: number | null;
}

export interface BirthdayInput {
  name?: string;
  month?: number;
  day?: number;
  year?: number | null;
  notes?: string;
  reminder?: BirthdayReminder | null;
}

export interface ApiToken {
  id: string;
  name: string;
  scope: "read" | "read-write";
  kind: "api" | "device";
  createdAt: string;
  lastUsedAt: string | null;
}

export interface HistoryEntry {
  id: string;
  time: string;
  client: string;
  action: string;
  summary: string;
}

export interface ImportResult {
  added: number;
  updated: number;
  skipped: number;
  dropped: Record<string, number>;
}

export interface PasskeyInfo {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface MfaStatus {
  enabled: boolean;
  totp: boolean;
  passkeys: PasskeyInfo[];
  recoveryCodesLeft: number;
}

export interface LoginReply {
  ok: boolean;
  /** Device token, when signing in with mode "token" (the iPhone app). */
  token?: string;
  mfaRequired?: boolean;
  mfaToken?: string;
  methods?: ("totp" | "passkey" | "recovery")[];
  passkeyOptions?: unknown;
}

export interface DueReminder {
  id: string;
  fireAt: string;
  title: string;
  body: string;
  kind: "event" | "birthday";
  targetId: string;
  start: string;
}
