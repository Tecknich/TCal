import { expect, test } from "@playwright/test";

// The iPhone app signs in with a one-time code from Settings (shown as a QR code).
test("Settings makes a one-time pairing code that signs in a phone once", async ({ page, request }) => {
  await page.goto("/#/settings");
  await page.getByRole("button", { name: "Add an iPhone" }).click();
  await expect(page.getByAltText("Pairing QR code")).toBeVisible();
  const code = await page.getByTestId("pair-code").innerText();
  expect(code).toMatch(/^[A-Z2-9]{5}-[A-Z2-9]{5}$/);

  const first = await request.post("/api/v1/auth/pair", { data: { code, deviceName: "Test iPhone" } });
  expect(first.ok()).toBe(true);
  const { token } = await first.json();
  const sync = await request.post("/api/v1/sync", { data: { since: 0 }, headers: { authorization: `Bearer ${token}` } });
  expect(sync.ok()).toBe(true);
  expect((await sync.json()).rows.some((r: { entity: string }) => r.entity === "calendar")).toBe(true);
  expect((await request.post("/api/v1/auth/pair", { data: { code } })).status()).toBe(401);

  await page.reload();
  await expect(page.getByText("Test iPhone")).toBeVisible();
  page.once("dialog", (d) => void d.accept());
  await page.getByRole("listitem").filter({ hasText: "Test iPhone" }).getByRole("button", { name: "Revoke" }).click();
  await expect(page.getByText("Test iPhone")).toHaveCount(0);
});
