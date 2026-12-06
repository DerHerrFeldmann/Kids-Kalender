// @ts-check
const { defineConfig } = require("@playwright/test");

const API_PORT = 8787;

module.exports = defineConfig({
  testDir: "./tests",
  fullyParallel: true,
  reporter: "list",
  use: {
    baseURL: "http://localhost:8934",
  },
  webServer: [
    {
      command: "python3 tests/support/static-server.py 8934 .",
      url: "http://localhost:8934/index.html",
      reuseExistingServer: true,
    },
    {
      // The real worker with a real (local) D1 database, so the sync tests
      // exercise the same code and SQL that production runs. Fresh state on
      // every run.
      command: "./scripts/e2e-api.sh",
      url: `http://127.0.0.1:${API_PORT}/api/health`,
      reuseExistingServer: !process.env.CI,
      timeout: 120000,
    },
  ],
});
