import { type APIRequestContext, type Page, expect } from "@playwright/test";
import { DateTime } from "luxon";

export const ZONE = "Europe/London";
export const PASSWORD = "correct horse battery staple";

/** Wednesday of the current week (weeks start on Monday) at a local time, as a UTC instant. */
export function thisWeek(weekday: number, hour: number, minute = 0): DateTime {
  return DateTime.now().setZone(ZONE).startOf("week").plus({ days: weekday - 1 }).set({ hour, minute, second: 0, millisecond: 0 });
}

export const uniq = (p: string) => `${p} ${Math.random().toString(36).slice(2, 7)}`;

export async function apiPost<T>(request: APIRequestContext, path: string, data: unknown): Promise<T> {
  const r = await request.post(`/api/v1${path}`, { data });
  expect(r.ok(), await r.text()).toBeTruthy();
  return (await r.json()) as T;
}

export async function apiGet<T>(request: APIRequestContext, path: string): Promise<T> {
  const r = await request.get(`/api/v1${path}`);
  expect(r.ok(), await r.text()).toBeTruthy();
  return (await r.json()) as T;
}

export async function openCalendar(page: Page, view: "Month" | "Week" | "Day" | "Agenda") {
  await page.goto("/#/calendar");
  await page.getByRole("tab", { name: view }).click();
  await expect(page.locator(".fc")).toBeVisible();
}

export const isPhone = (page: Page) => (page.viewportSize()?.width ?? 1000) < 760;
