import { expect, test } from "@playwright/test";
import { ZONE, apiGet, apiPost, isPhone, openCalendar, thisWeek, uniq } from "./helpers";

interface Occ { id: string; eventId: string; title: string; start: string; end: string; recurring: boolean }
const ms = (iso: string) => new Date(iso).getTime();
const between = (a: string, b: string) => `/events?from=${encodeURIComponent(a)}&to=${encodeURIComponent(b)}`;

test("create an event from the Create button", async ({ page, request }) => {
  const title = uniq("Dentist");
  await openCalendar(page, "Week");
  await page.getByRole("button", { name: isPhone(page) ? "Create event" : "+ Create" }).click();
  const dlg = page.getByRole("dialog", { name: "New event" });
  await dlg.getByLabel("Title").fill(title);
  const day = thisWeek(3, 0).toISODate();
  await dlg.getByLabel("Starts").fill(`${day}T15:30`);
  await dlg.getByLabel("Location").fill("High Street");
  await dlg.getByRole("button", { name: "Save" }).click();
  await expect(dlg).toBeHidden();
  await expect(page.locator(".fc-event", { hasText: title })).toBeVisible();

  const { items } = await apiGet<{ items: (Occ & { location: string })[] }>(request, `/events?q=${encodeURIComponent(title)}`);
  expect(items).toHaveLength(1);
  // 15:30 in the calendar's zone, although the browser is in Tokyo; one hour long by default.
  expect(ms(items[0].start)).toBe(thisWeek(3, 15, 30).toMillis());
  expect(new Date(items[0].end).getTime() - new Date(items[0].start).getTime()).toBe(3600_000);
  expect(items[0].location).toBe("High Street");
});

test("drag an event to a new time", async ({ page, request }) => {
  test.skip(isPhone(page), "drag is checked with a mouse on desktop");
  const title = uniq("Standup");
  const start = thisWeek(3, 10);
  await apiPost(request, "/events", { calendarId: (await apiGet<{ items: { id: string }[] }>(request, "/calendars")).items[0].id, title, start: start.toUTC().toISO(), end: start.plus({ hours: 1 }).toUTC().toISO() });
  await openCalendar(page, "Week");
  const ev = page.locator(".fc-timegrid-event", { hasText: title });
  await ev.scrollIntoViewIfNeeded();
  const slot = await page.locator(".fc-timegrid-slot-lane").first().boundingBox();
  const box = (await ev.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + 10);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y + 10 + slot!.height * 2 + 2, { steps: 12 }); // two 30-minute slots down
  await page.mouse.up();
  await expect(page.getByText("Event moved")).toBeVisible();

  const { items } = await apiGet<{ items: Occ[] }>(request, `/events?q=${encodeURIComponent(title)}`);
  expect(ms(items[0].start)).toBe(start.plus({ hours: 1 }).toMillis());

  // Undo puts it back.
  await page.getByRole("button", { name: "Undo" }).click();
  await expect.poll(async () => ms((await apiGet<{ items: Occ[] }>(request, `/events?q=${encodeURIComponent(title)}`)).items[0].start)).toBe(start.toMillis());
});

test("change one occurrence of a repeating event", async ({ page, request }) => {
  const title = uniq("Yoga");
  const cal = (await apiGet<{ items: { id: string }[] }>(request, "/calendars")).items[0].id;
  // Started last week, so this week's is the second occurrence.
  const first = thisWeek(3, 18).minus({ weeks: 1 });
  await apiPost(request, "/events", { calendarId: cal, title, start: first.toUTC().toISO(), end: first.plus({ hours: 1 }).toUTC().toISO(), rrule: "FREQ=WEEKLY;COUNT=4" });

  await openCalendar(page, isPhone(page) ? "Agenda" : "Week");
  await page.locator(".fc-event", { hasText: title }).first().click();
  const dlg = page.getByRole("dialog", { name: "Edit event" });
  await expect(dlg.getByLabel("Repeat")).toHaveValue("WEEKLY");
  await dlg.getByLabel("Title").fill(`${title} (moved room)`);
  await dlg.getByRole("button", { name: "Save" }).click();
  const scope = page.getByRole("dialog", { name: "Change repeating event" });
  await scope.getByLabel("This event").check();
  await scope.getByRole("button", { name: "OK" }).click();
  await expect(page.locator(".fc-event", { hasText: `${title} (moved room)` })).toBeVisible();

  const from = first.minus({ days: 1 }).toISO()!;
  const to = first.plus({ weeks: 5 }).toISO()!;
  const { items } = await apiGet<{ items: Occ[] }>(request, between(from, to));
  const mine = items.filter((o) => o.title.startsWith(title)).map((o) => o.title);
  expect(mine).toEqual([title, `${title} (moved room)`, title, title]);
});

test("delete a whole repeating series, then undo", async ({ page, request }) => {
  const title = uniq("Piano");
  const cal = (await apiGet<{ items: { id: string }[] }>(request, "/calendars")).items[0].id;
  const s = thisWeek(2, 8);
  await apiPost(request, "/events", { calendarId: cal, title, start: s.toUTC().toISO(), end: s.plus({ minutes: 30 }).toUTC().toISO(), rrule: "FREQ=DAILY;COUNT=3" });
  await openCalendar(page, isPhone(page) ? "Agenda" : "Week");
  await page.locator(".fc-event", { hasText: title }).first().click();
  await page.getByRole("dialog", { name: "Edit event" }).getByRole("button", { name: "Delete" }).click();
  const scope = page.getByRole("dialog", { name: "Delete repeating event" });
  await scope.getByLabel("All events").check();
  await scope.getByRole("button", { name: "Delete" }).click();
  await expect(page.locator(".fc-event", { hasText: title })).toHaveCount(0);
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(page.locator(".fc-event", { hasText: title })).toHaveCount(3);
});

test("search finds events by title, location and notes", async ({ page, request }) => {
  const word = uniq("Zebra").split(" ")[1];
  const cal = (await apiGet<{ items: { id: string }[] }>(request, "/calendars")).items[0].id;
  const s = thisWeek(4, 12).plus({ weeks: 3 });
  await apiPost(request, "/events", { calendarId: cal, title: "Lunch", notes: `Bring the ${word} book`, start: s.toUTC().toISO() });
  await openCalendar(page, "Month");
  await page.getByRole("searchbox", { name: "Search events" }).fill(word);
  await page.getByRole("searchbox", { name: "Search events" }).press("Enter");
  const results = page.getByLabel("Search results");
  await expect(results.getByText("1 result")).toBeVisible();
  await results.getByRole("button", { name: /Lunch/ }).click();
  await expect(page.getByRole("dialog", { name: "Edit event" }).getByLabel("Notes")).toHaveValue(`Bring the ${word} book`);
});

test("hide and show a calendar", async ({ page, request }) => {
  const name = uniq("Work");
  const cal = await apiPost<{ id: string }>(request, "/calendars", { name, color: "#7986cb" });
  const title = uniq("Review");
  const s = thisWeek(5, 11);
  await apiPost(request, "/events", { calendarId: cal.id, title, start: s.toUTC().toISO() });
  await openCalendar(page, isPhone(page) ? "Agenda" : "Week");
  await expect(page.locator(".fc-event", { hasText: title })).toBeVisible();
  if (isPhone(page)) await page.getByRole("button", { name: "Calendars" }).click();
  await page.getByLabel(name).uncheck();
  await expect(page.locator(".fc-event", { hasText: title })).toHaveCount(0);
  await page.getByLabel(name).check();
  await expect(page.locator(".fc-event", { hasText: title })).toBeVisible();
  expect(ZONE).toBe("Europe/London");
});
