import { expect, test } from "@playwright/test";
import { isPhone, openCalendar } from "./helpers";

test("US holidays show on the calendar, open as a note, and hide with their calendar", async ({ page }) => {
  await openCalendar(page, "Month");
  await page.getByRole("searchbox", { name: "Search events" }).fill("Thanksgiving");
  await page.getByRole("searchbox", { name: "Search events" }).press("Enter");
  const results = page.getByLabel("Search results");
  await results.getByRole("button", { name: /Thanksgiving Day/ }).first().click();
  await expect(page.getByText("Thanksgiving Day: US federal holiday")).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await results.getByRole("button", { name: "Show" }).first().click();
  const holiday = page.locator(".fc-event.ev-holiday", { hasText: "Thanksgiving Day" });
  await expect(holiday).toBeVisible();
  if (isPhone(page)) await page.getByRole("button", { name: "Calendars" }).click();
  await page.getByLabel("US Holidays").uncheck();
  await expect(holiday).toHaveCount(0);
  await page.getByLabel("US Holidays").check();
  await expect(holiday).toBeVisible();
});
