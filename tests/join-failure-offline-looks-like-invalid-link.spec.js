// A failed join must say why: offline keeps the link to retry later, an
// invalid link is dropped.
const { test, expect } = require("@playwright/test");

test.use({ serviceWorkers: "block" });

const KEY = "a".repeat(43);

async function openLink(page, respond) {
  const alerts = [];
  page.on("dialog", (d) => {
    alerts.push(d.message());
    d.dismiss();
  });
  await page.addInitScript(() => (window.KK_API_BASE = "http://127.0.0.1:8787"));
  await page.route("http://127.0.0.1:8787/api/**", respond);
  await page.goto(`/index.html#k=${KEY}`);
  await page.waitForSelector("#dayGrid .day-cell");
  await expect.poll(() => alerts.length).toBe(1);
  return alerts[0];
}

test("offline: says there is no connection and keeps the link", async ({ page }) => {
  const message = await openLink(page, (route) => route.abort());
  expect(message).toContain("Keine Verbindung");
  expect(await page.evaluate(() => location.hash)).toBe(`#k=${KEY}`);
});

test("unauthorized: says the link is invalid and drops it", async ({ page }) => {
  const message = await openLink(page, (route) => route.fulfill({ status: 401, body: "{}" }));
  expect(message).toContain("Link ungültig");
  expect(await page.evaluate(() => location.hash)).toBe("");
});
