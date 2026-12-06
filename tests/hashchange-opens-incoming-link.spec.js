// A #share= (or #k=) link opened in an already-open tab only changes the
// hash; it must be handled like one present at load.
const { test, expect } = require("@playwright/test");

test.use({ serviceWorkers: "block" });

test("a #share= link arriving after load opens the import dialog", async ({ page }) => {
  await page.goto("/index.html");
  await page.waitForSelector("#dayGrid .day-cell");
  const payload = Buffer.from(JSON.stringify({ y: 2026, m: 8, entries: { "2026-08-05": "p1" } })).toString("base64url");
  await page.evaluate((p) => (location.hash = `#share=${p}`), payload);
  await expect(page.locator("#importDialog")).toHaveJSProperty("open", true);
});
