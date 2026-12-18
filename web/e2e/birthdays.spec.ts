import { expect, test } from "@playwright/test";
import { DateTime } from "luxon";
import { ZONE, openCalendar, uniq } from "./helpers";

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

test("add a birthday on the Birthdays tab; it shows on the calendar", async ({ page }) => {
  const name = uniq("Anna");
  const when = DateTime.now().setZone(ZONE).plus({ days: 3 });
  const year = when.year - 34;

  await page.goto("/#/birthdays");
  await expect(page.getByRole("heading", { name: "Birthdays" })).toBeVisible();
  await page.getByRole("button", { name: "+ Add birthday" }).click();
  const dlg = page.getByRole("dialog", { name: "Add birthday" });
  await dlg.getByLabel("Name").fill(name);
  await dlg.getByLabel("Month").selectOption(String(when.month));
  await dlg.getByLabel("Day").selectOption(String(when.day));
  await dlg.getByLabel("Year").fill(String(year));
  await dlg.getByRole("button", { name: "Save" }).click();
  await expect(dlg).toBeHidden();

  const row = page.getByRole("button", { name: new RegExp(name) });
  await expect(row).toContainText("In 3 days");
  await expect(row).toContainText(`${when.day} ${MONTHS[when.month - 1]} ${year} · turns 34`);

  // The search box filters the list.
  await page.getByRole("searchbox", { name: "Search birthdays" }).fill(name);
  await expect(page.locator(".bday-row")).toHaveCount(1);

  // On the calendar, as an all-day entry; clicking it opens the birthday.
  await openCalendar(page, "Month");
  if (when.month !== DateTime.now().setZone(ZONE).month) await page.getByRole("button", { name: "Next" }).click();
  // Other tests add birthdays on the same day, so on a small screen this one can
  // be folded into the day's "+N more" list: open it if so.
  // "Anna xyz's birthday", but "Anna xys' birthday" when the random name ends in s.
  const title = `${name}${name.endsWith("s") ? "'" : "'s"} birthday (34)`;
  const entry = page.locator(".fc-event", { hasText: title }).filter({ visible: true });
  const more = page.locator(`.fc-daygrid-day[data-date="${when.toISODate()}"] .fc-daygrid-more-link`);
  const reveal = async () => {
    await expect(entry.or(more).first()).toBeVisible();
    if (!(await entry.count())) await more.click();
    // The "+N more" popover may stay open after a change, showing a second copy.
    await expect(entry.last()).toBeVisible();
  };
  await reveal();
  await entry.last().click();
  const edit = page.getByRole("dialog", { name: "Edit birthday" });
  await expect(edit.getByLabel("Name")).toHaveValue(name);

  // Delete, then undo from the toast.
  await edit.getByRole("button", { name: "Delete" }).click();
  await expect(entry).toHaveCount(0);
  await page.getByRole("button", { name: "Undo" }).click();
  await reveal();
});

test("Settings section links scroll within Settings", async ({ page }) => {
  await page.goto("/#/settings");
  const nav = page.getByRole("navigation", { name: "Settings sections" });
  await nav.getByRole("button", { name: "History" }).click();
  await expect(page.getByRole("heading", { name: "History", level: 2 })).toBeInViewport();
  await nav.getByRole("button", { name: "Calendars" }).click();
  await expect(page.getByRole("heading", { name: "Calendars", level: 2 })).toBeInViewport();
  expect(new URL(page.url()).hash).toBe("#/settings");
});
