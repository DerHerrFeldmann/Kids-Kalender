// The uptime check (.github/workflows/health.yml) is the only thing that
// notices a dead worker or cron. Plain text checks, no browser needed.
const { test, expect } = require("@playwright/test");
const fs = require("fs");
const path = require("path");

const workflow = fs.readFileSync(path.join(__dirname, "..", ".github", "workflows", "health.yml"), "utf8");

test("runs every 6 hours and on demand", () => {
  expect(workflow).toMatch(/^\s*schedule:\s*\n\s*- cron: '17 \*\/6 \* \* \*'/m);
  expect(workflow).toMatch(/^\s*workflow_dispatch:/m);
});

test("checks the API in strict mode and the Pages site including sw.js, failing on errors", () => {
  const curls = workflow.split("\n").filter((line) => line.includes("curl "));
  expect(curls.length).toBe(3);
  for (const line of curls) expect(line).toMatch(/ -f /);
  expect(workflow).toContain("'https://apartogether-api.markofeldmann-development.workers.dev/api/health?strict=1'");
  expect(workflow).toContain("'https://derherrfeldmann.github.io/Kids-Kalender/'");
  expect(workflow).toContain("'https://derherrfeldmann.github.io/Kids-Kalender/sw.js'");
});

test("needs no secrets and no token permissions", () => {
  expect(workflow).not.toMatch(/\$\{\{[^}]*(secrets|github\.token)|GITHUB_TOKEN/);
  expect(workflow).toMatch(/^permissions: \{\}$/m);
});
