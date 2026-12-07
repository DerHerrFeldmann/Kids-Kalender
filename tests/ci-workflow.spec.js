// The CI workflows (.github/workflows/ci.yml, nightly.yml) are the only
// thing that runs the suites on GitHub. Plain text checks, no browser.
const { test, expect } = require("@playwright/test");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const read = (name) => fs.readFileSync(path.join(ROOT, ".github", "workflows", name), "utf8");
const ci = read("ci.yml");
const nightly = read("nightly.yml");

/** The body of one job: from "  <name>:" to the next job (or the end). */
function job(workflow, name) {
  const match = workflow.match(new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [\\w-]+:\\n|(?![\\s\\S]))`, "m"));
  expect(match, `job ${name}`).not.toBeNull();
  return match[1];
}

test("ci.yml runs on pushes to main, pull requests and on demand, cancelling superseded runs", () => {
  expect(ci).toMatch(/^on:\n  push:\n    branches: \[main\]\n  pull_request:\n  workflow_dispatch:\n/m);
  expect(ci).toMatch(/^concurrency:\n  group: ci-\$\{\{ github\.ref \}\}\n  cancel-in-progress: true$/m);
});

test("nightly.yml runs daily at 03:17 UTC and on demand", () => {
  expect(nightly).toMatch(/^  schedule:\n    - cron: '17 3 \* \* \*'\n  workflow_dispatch:$/m);
});

for (const [name, workflow] of [["ci.yml", ci], ["nightly.yml", nightly]]) {
  test(`${name}: read-only token, no secrets, CI mode in Berlin time`, () => {
    expect(workflow).toMatch(/^permissions:\n  contents: read$/m);
    expect(workflow).not.toMatch(/secrets\.|GITHUB_TOKEN|github\.token|CLOUDFLARE/);
    expect(workflow).toMatch(/^env:\n  CI: true\n/m);
    expect(workflow).toMatch(/^  TZ: Europe\/Berlin$/m);
  });

  test(`${name}: actions are pinned to a major version tag or a commit SHA`, () => {
    const uses = [...workflow.matchAll(/uses: (\S+)/g)].map((m) => m[1]);
    expect(uses.length).toBeGreaterThan(0);
    for (const ref of uses) expect(ref).toMatch(/^actions\/[\w-]+@(v\d+|[0-9a-f]{40})$/);
  });

  test(`${name}: Node from .nvmrc, the version the suites run with locally`, () => {
    const setups = workflow.match(/uses: actions\/setup-node@/g).length;
    expect(workflow.match(/node-version-file: \.nvmrc/g)).toHaveLength(setups);
    expect(fs.readFileSync(path.join(ROOT, ".nvmrc"), "utf8").trim()).toMatch(/^\d+$/);
  });
}

test("ci.yml: server unit tests with vitest", () => {
  const body = job(ci, "server-unit");
  expect(body).toContain("working-directory: server");
  expect(body).toContain("npx vitest run");
});

test("ci.yml: Chromium e2e in 4 shards without the axe matrix, blob reports merged into one HTML report", () => {
  const body = job(ci, "e2e");
  expect(body).toMatch(/fail-fast: false\n\s+matrix:\n\s+shard: \[1, 2, 3, 4\]/);
  expect(body).toContain("npx playwright install --with-deps chromium");
  expect(body).toContain("npx playwright test --project=chromium --grep-invert @matrix --shard=${{ matrix.shard }}/4");
  // The local API worker for the sync specs.
  expect(body).toMatch(/- run: npm ci\n\s+working-directory: server/);
  expect(body).toContain("path: ~/.cache/ms-playwright");
  expect(body).toContain("path: blob-report/");
  expect(body).toContain("retention-days: 7");
  const report = job(ci, "report");
  expect(report).toContain("needs: e2e");
  expect(report).toContain("if: ${{ !cancelled() }}");
  expect(report).toContain("pattern: blob-report-*");
  expect(report).toContain("npx playwright merge-reports --reporter html ./all-blob-reports");
});

test("ci.yml: the @ios subset runs in WebKit, in parallel to the Chromium shards", () => {
  const body = job(ci, "webkit-ios");
  expect(body).not.toContain("needs:");
  expect(body).toContain("npx playwright install --with-deps webkit");
  expect(body).toContain("npx playwright test --project=webkit-iphone");
});

test("nightly.yml: the axe matrix and a retry-free flake probe", () => {
  expect(job(nightly, "axe-matrix")).toContain("npx playwright test --project=chromium --grep @matrix");
  const probe = job(nightly, "flake-probe");
  expect(probe).toContain("--repeat-each=2 --retries=0");
  for (const spec of probe.match(/tests\/[\w-]+\.spec\.js/g)) {
    expect(fs.existsSync(path.join(ROOT, spec)), spec).toBe(true);
  }
});

test("the config the workflows rely on: CI mode, shards' blob reports, the two projects", () => {
  const config = fs.readFileSync(path.join(ROOT, "playwright.config.js"), "utf8");
  expect(config).toContain("forbidOnly: CI");
  expect(config).toContain("retries: CI ? 2 : 0");
  expect(config).toMatch(/reporter: CI \? \[\["blob"\]/);
  expect(config).toContain('name: "chromium"');
  expect(config).toMatch(/name: "webkit-iphone",\n\s+grep: \/@ios\//);
  // Never reuse a leftover server in CI.
  expect(config.match(/reuseExistingServer: !CI/g)).toHaveLength(2);
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  expect(pkg.scripts["test:ci"]).toBe("playwright test --project=chromium --grep-invert @matrix");
  expect(pkg.scripts["test:matrix"]).toBe("playwright test --project=chromium --grep @matrix");
  expect(pkg.scripts["test:ios"]).toBe("playwright test --project=webkit-iphone");
});
