import * as rrulePkg from "rrule";
import { badRequest } from "./errors.js";
import { dateToFloating, floatingToDate, fromFloating, toFloating } from "./time.js";

// Node loads rrule's CommonJS build (RRule on the default export); bundlers load its ES build.
type RRuleModule = typeof import("rrule");
const mod = rrulePkg as unknown as RRuleModule & { default?: RRuleModule };
const RRule = mod.RRule ?? mod.default!.RRule;
type RRuleT = InstanceType<typeof RRule>;

const ALLOWED = new Set(["FREQ", "INTERVAL", "COUNT", "UNTIL", "BYDAY", "BYMONTHDAY", "BYMONTH", "BYSETPOS", "WKST", "BYYEARDAY", "BYWEEKNO"]);

/** Validates an RFC 5545 RRULE and returns it without the "RRULE:" prefix. */
export function normalizeRrule(input: string): string {
  const body = input.trim().replace(/^RRULE:/i, "");
  const parts = body.split(";").filter(Boolean);
  for (const p of parts) {
    const key = p.split("=")[0]?.toUpperCase();
    if (!key || !ALLOWED.has(key)) throw badRequest(`unsupported RRULE part: ${p}`);
  }
  try {
    const opts = RRule.parseString(body);
    if (opts.freq === undefined) throw new Error("FREQ missing");
    if (opts.count != null && opts.until != null) throw new Error("COUNT and UNTIL cannot both be set");
  } catch (e) {
    throw badRequest(`invalid RRULE: ${(e as Error).message}`);
  }
  return parts.map((p) => p.toUpperCase()).join(";");
}

export interface Recurring {
  start: string;
  all_day: number;
  timezone: string;
  rrule: string;
}

/** Floating start of the series. */
export function seriesFloatingStart(ev: Recurring): Date {
  return ev.all_day ? dateToFloating(ev.start) : toFloating(ev.start, ev.timezone);
}

export function buildRule(ev: Recurring): RRuleT {
  const opts = RRule.parseString(ev.rrule);
  if (opts.until) {
    // Stored UNTIL is a real UTC instant for timed events; move it into floating space.
    opts.until = ev.all_day
      ? opts.until
      : toFloating(opts.until.toISOString(), ev.timezone);
  }
  return new RRule({ ...opts, dtstart: seriesFloatingStart(ev) });
}

/** Occurrence key (= original start) for a floating occurrence time. */
export function keyOf(ev: Recurring, floating: Date): string {
  return ev.all_day ? floatingToDate(floating) : fromFloating(floating, ev.timezone);
}

export function floatingOfKey(ev: Recurring, key: string): Date {
  return ev.all_day ? dateToFloating(key) : toFloating(key, ev.timezone);
}

/** Floating occurrence starts in [from, to] (inclusive). */
export function between(ev: Recurring, from: Date, to: Date): Date[] {
  return buildRule(ev).between(from, to, true);
}

export function isOccurrence(ev: Recurring, key: string): boolean {
  const f = floatingOfKey(ev, key);
  return buildRule(ev).between(f, f, true).length === 1;
}

/** Number of occurrences strictly before the occurrence `key`. */
export function countBefore(ev: Recurring, key: string): number {
  const f = floatingOfKey(ev, key);
  return buildRule(ev).between(seriesFloatingStart(ev), f, true).filter((d) => d < f).length;
}

/** Rewrites one part of an RRULE (or removes it when value is null). */
export function setRrulePart(rrule: string, key: string, value: string | null): string {
  const parts = rrule.split(";").filter((p) => !p.toUpperCase().startsWith(key + "="));
  if (value !== null) parts.push(`${key}=${value}`);
  return parts.join(";");
}

export function getRrulePart(rrule: string, key: string): string | null {
  const p = rrule.split(";").find((x) => x.toUpperCase().startsWith(key + "="));
  return p ? p.slice(key.length + 1) : null;
}

/** UNTIL value that ends the series just before the occurrence `key`. */
export function untilBefore(ev: Recurring, key: string): string {
  if (ev.all_day) {
    const d = dateToFloating(key);
    d.setUTCDate(d.getUTCDate() - 1);
    return floatingToDate(d).replaceAll("-", "");
  }
  const t = new Date(new Date(key).getTime() - 1000);
  return t.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}
