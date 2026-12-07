// A failed join must say why: offline keeps the link to retry later, an
// invalid link is dropped. Migrated from window.alert (a no-op in an iOS
// home-screen app) to the in-app info alert, #infoDialog.
const { test, expect } = require("@playwright/test");
const { API_BASE } = require("./support/env");

test.use({ serviceWorkers: "block" });

const KEY = "a".repeat(43);

async function openLink(page, respond) {
  let native = 0;
  page.on("dialog", (d) => {
    native++;
    d.dismiss();
  });
  await page.addInitScript((base) => (window.KK_API_BASE = base), API_BASE);
  await page.route(`${API_BASE}/api/**`, respond);
  await page.goto(`/index.html#k=${KEY}`);
  await page.waitForSelector("#dayGrid .day-cell");
  await expect(page.locator("#infoDialog")).toHaveJSProperty("open", true);
  expect(native).toBe(0);
  return page.locator("#infoDialog").textContent();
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
