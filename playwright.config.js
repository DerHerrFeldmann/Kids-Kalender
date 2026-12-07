// @ts-check
const { defineConfig, devices } = require("@playwright/test");
const { STATIC_PORT, API_PORT, BASE_URL, API_BASE } = require("./tests/support/env");

const CI = !!process.env.CI;

module.exports = defineConfig({
  testDir: "./tests",
  fullyParallel: true,
  // A stray test.only must never silently shrink the CI run.
  forbidOnly: CI,
  retries: CI ? 2 : 0,
  // PW_WORKERS overrides; CI runners have 4 cores.
  workers: process.env.PW_WORKERS ? Number(process.env.PW_WORKERS) : CI ? 4 : undefined,
  // CI shards write blob reports that the workflow merges into one HTML report.
  reporter: CI ? [["blob"], ["github"], ["list"]] : "list",
  timeout: 30_000,
  expect: { timeout: 5_000 },
  use: {
    baseURL: BASE_URL,
    // The app follows the device language (English otherwise); the existing
    // specs assert the German UI, so they run on a German device.
    // tests/i18n.spec.js sets its own languages.
    locale: "de-DE",
    // Pinned so "today", month grids and handover texts never depend on the
    // machine running the suite (tests/dst-transition-days.spec.js covers
    // other zones explicitly).
    timezoneId: "Europe/Berlin",
    trace: "on-first-retry",
    screenshot: "only-on-failure",
  },
  projects: [
    // Every spec, Chromium.
    { name: "chromium", use: { browserName: "chromium" } },
    // The @ios subset on WebKit with an iPhone's viewport, touch and UA:
    // main screen, sheets, language switch, RTL, toolbar. Chromium-only
    // specs (CDP, clipboard, PushManager) are not tagged.
    {
      name: "webkit-iphone",
      grep: /@ios/,
      use: { ...devices["iPhone 15"] },
    },
  ],
  webServer: [
    {
      command: `python3 tests/support/static-server.py ${STATIC_PORT} .`,
      url: `${BASE_URL}/index.html`,
      // Locally a running server is reused; CI always starts its own, so a
      // leftover server can never serve stale files there.
      reuseExistingServer: !CI,
    },
    {
      // The real worker with a real (local) D1 database, so the sync tests
      // exercise the same code and SQL that production runs. Fresh state on
      // every run. The script reads STATIC_PORT/API_PORT itself.
      command: "./scripts/e2e-api.sh",
      url: `${API_BASE}/api/health`,
      reuseExistingServer: !CI,
      timeout: 120_000,
    },
  ],
});
