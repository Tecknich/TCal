import { execFileSync } from "node:child_process";
import { expect, test } from "@playwright/test";
import { DATA } from "../playwright.config";
import { PASSWORD } from "./helpers";

test("first-run setup sets the password and signs in", async ({ page }) => {
  const out = execFileSync("node", ["../server/dist/cli.js", "setup-code"], { env: { ...process.env, TCAL_DB: `${DATA}/tcal.db` } }).toString();
  const code = /setup code: (\S+)/.exec(out)![1];

  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Set up your calendar" })).toBeVisible();

  // A wrong code is refused.
  await page.getByLabel("Setup code").fill("wrong");
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByLabel("Password again").fill(PASSWORD);
  await page.getByRole("button", { name: /Set password/ }).click();
  await expect(page.getByRole("alert")).toBeVisible();

  await page.getByLabel("Setup code").fill(code);
  await page.getByRole("button", { name: /Set password/ }).click();
  await expect(page.getByRole("button", { name: "+ Create" })).toBeVisible();
  await page.context().storageState({ path: `${DATA}/state.json` });
});
