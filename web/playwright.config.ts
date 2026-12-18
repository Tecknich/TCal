import { defineConfig, devices } from "@playwright/test";

// End-to-end tests against the real server with a fresh database.
// Needs: npm run build here, and npm run build in ../server.
const PORT = 3199;
export const DATA = ".e2e-data";

export default defineConfig({
  testDir: "e2e",
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 30_000,
  reporter: [["list"]],
  use: {
    baseURL: `http://localhost:${PORT}`,
    // The browser is in another zone than the calendar, so times must come from the calendar's setting.
    timezoneId: "Asia/Tokyo",
    trace: "off",
  },
  webServer: {
    command: `rm -rf ${DATA} && mkdir -p ${DATA} && node ../server/dist/main.js`,
    url: `http://localhost:${PORT}/health`,
    reuseExistingServer: false,
    env: { TCAL_DB: `${DATA}/tcal.db`, TCAL_PORT: String(PORT), TCAL_TZ: "Europe/London", TCAL_WEB_DIR: "dist" },
    stdout: "ignore",
  },
  projects: [
    { name: "setup", testMatch: /setup\.ts/ },
    {
      name: "desktop",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 }, storageState: `${DATA}/state.json` },
      dependencies: ["setup"],
      testIgnore: /setup\.ts/,
    },
    {
      name: "phone",
      use: { ...devices["Pixel 7"], storageState: `${DATA}/state.json` },
      dependencies: ["desktop"],
      testIgnore: [/setup\.ts/, /auth\.spec\.ts/],
    },
  ],
});
