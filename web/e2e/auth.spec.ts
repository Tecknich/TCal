import { type CDPSession, type Page, expect, test } from "@playwright/test";
import { Secret, TOTP } from "otpauth";
import { PASSWORD } from "./helpers";

// Sign-in flows use their own browser session, so signing out doesn't affect other tests.
test.use({ storageState: { cookies: [], origins: [] } });
test.describe.configure({ mode: "serial" });

async function signIn(page: Page) {
  await page.goto("/");
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

const expectSignedIn = (page: Page) => expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();

async function signOut(page: Page) {
  await page.goto("/#/settings");
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
}

test("wrong password is refused; the right one signs in", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("Password").fill("not the password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveText(/wrong password/);
  await signIn(page);
  await expectSignedIn(page);
});

test("authenticator app: set up, sign in with a code and a recovery code, turn off", async ({ page }) => {
  await signIn(page);
  await page.goto("/#/settings");
  await page.getByRole("button", { name: "Set up" }).click();
  await page.getByRole("dialog").getByLabel("Your password").fill(PASSWORD);
  await page.getByRole("button", { name: "Continue" }).click();
  const secret = (await page.getByTestId("totp-secret").textContent())!;
  const totp = new TOTP({ secret: Secret.fromBase32(secret), digits: 6, period: 30 });
  await page.getByLabel("Code from the app").fill(totp.generate());
  await page.getByRole("button", { name: "Turn on" }).click();

  const codesDlg = page.getByRole("dialog", { name: "Your recovery codes" });
  // allTextContents() doesn't wait, so wait for the dialog's codes to appear first.
  await expect(codesDlg.locator("code")).toHaveCount(10);
  const codes = await codesDlg.locator("code").allTextContents();
  expect(codes).toHaveLength(10);
  await codesDlg.getByRole("button", { name: "I've saved them" }).click();
  await expect(page.locator(".badge.on")).toHaveText("On");

  // Code: the next 30-second step's code is accepted (one step of drift), and isn't a reuse.
  await signOut(page);
  await signIn(page);
  await expect(page.getByRole("heading", { name: "Second step" })).toBeVisible();
  await page.getByLabel("Code from your authenticator app").fill("000000");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await page.getByLabel("Code from your authenticator app").fill(totp.generate({ timestamp: Date.now() + 30_000 }));
  await page.getByRole("button", { name: "Continue" }).click();
  await expectSignedIn(page);

  // Recovery code.
  await signOut(page);
  await signIn(page);
  await page.getByRole("button", { name: "Use a recovery code" }).click();
  await page.getByLabel("Recovery code").fill(codes[0]);
  await page.getByRole("button", { name: "Continue" }).click();
  await expectSignedIn(page);

  // Turn off again.
  await page.goto("/#/settings");
  await expect(page.getByText("9 of 10 unused.")).toBeVisible();
  await page.getByRole("button", { name: "Turn off" }).click();
  await page.getByRole("dialog").getByLabel("Your password").fill(PASSWORD);
  await page.getByRole("dialog").getByRole("button", { name: "Turn off" }).click();
  await expect(page.getByRole("button", { name: "Set up" })).toBeVisible();
});

test("passkey: add one, sign in with it alone, remove it", async ({ page }) => {
  const cdp: CDPSession = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });

  await signIn(page);
  await page.goto("/#/settings");
  await page.getByRole("button", { name: "Add passkey" }).click();
  const dlg = page.getByRole("dialog", { name: "Add a passkey" });
  await dlg.getByLabel("Name").fill("Test key");
  await dlg.getByLabel("Your password").fill(PASSWORD);
  await dlg.getByRole("button", { name: "Add passkey" }).click();
  // First second factor: recovery codes are shown (the authenticator test made new ones already, so maybe not).
  const codes = page.getByRole("dialog", { name: "Your recovery codes" });
  if (await codes.isVisible().catch(() => false)) await codes.getByRole("button", { name: "I've saved them" }).click();
  await expect(page.getByText("Test key")).toBeVisible();

  // Passkey on its own.
  await signOut(page);
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await expectSignedIn(page);

  // Password, then the passkey as the second step.
  await signOut(page);
  await signIn(page);
  await page.getByRole("button", { name: "Use a passkey" }).click();
  await expectSignedIn(page);

  await page.goto("/#/settings");
  await page.getByRole("button", { name: "Remove" }).click();
  await page.getByRole("dialog").getByLabel("Your password").fill(PASSWORD);
  await page.getByRole("dialog").getByRole("button", { name: "Remove" }).click();
  await expect(page.getByText("Test key")).toHaveCount(0);
  await expect(page.locator(".badge").first()).toHaveText("Off");
});

test("API tokens are shown once and can be revoked", async ({ page, request }) => {
  await signIn(page);
  await page.goto("/#/settings");
  await page.getByLabel("Token name").fill("Claude test");
  await page.getByRole("button", { name: "Create token" }).click();
  const token = (await page.getByTestId("new-token").textContent())!;
  await page.getByRole("button", { name: "Done" }).click();
  const r = await request.get("/api/v1/calendars", { headers: { authorization: `Bearer ${token}` } });
  expect(r.ok()).toBeTruthy();
  page.once("dialog", (d) => void d.accept());
  await page.getByRole("listitem").filter({ hasText: "Claude test" }).getByRole("button", { name: "Revoke" }).click();
  await expect(page.getByText("Claude test")).toHaveCount(0);
  expect((await request.get("/api/v1/calendars", { headers: { authorization: `Bearer ${token}` } })).status()).toBe(401);
});

test("Claude connects with OAuth: sign in, approve, get a token", async ({ browser, request }) => {
  // Service workers are blocked only so the test can catch the redirect (Playwright can't see through one).
  const ctx = await browser.newContext({ serviceWorkers: "block" });
  const page = await ctx.newPage();
  const { createHash, randomBytes } = await import("node:crypto");
  const cb = "https://claude.ai/api/mcp/auth_callback";
  const reg = await request.post("/oauth/register", { data: { client_name: "Claude", redirect_uris: [cb] } });
  expect(reg.status()).toBe(201);
  const clientId = (await reg.json()).client_id as string;
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: cb, state: "s1", code_challenge: challenge, code_challenge_method: "S256" });

  // The redirect back to Claude is caught here; the test reads the code from it.
  let callback = "";
  await page.route("**/oauth/authorize", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const res = await route.fetch({ maxRedirects: 0 });
    callback = res.headers().location ?? "";
    return route.fulfill({ status: 200, contentType: "text/html", body: "<p>back in Claude</p>" });
  });

  // Signed out: the app's own sign-in comes first, then the approval page.
  await page.goto(`/oauth/authorize?${q}`);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Connect to your calendar" })).toBeVisible();
  await expect(page.getByText("Claude wants to use your calendar")).toBeVisible();
  await page.getByRole("button", { name: "Allow" }).click();
  await expect(page.getByText("back in Claude")).toBeVisible();

  const back = new URL(callback);
  expect(back.searchParams.get("state")).toBe("s1");
  const tok = await request.post("/oauth/token", {
    form: { grant_type: "authorization_code", code: back.searchParams.get("code")!, client_id: clientId, redirect_uri: cb, code_verifier: verifier },
  });
  expect(tok.ok(), await tok.text()).toBeTruthy();
  const { access_token } = await tok.json();
  const r = await request.get("/api/v1/calendars", { headers: { authorization: `Bearer ${access_token}` } });
  expect(r.ok()).toBeTruthy();
  await ctx.close();
});
