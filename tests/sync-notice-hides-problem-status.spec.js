const { test, expect } = require("@playwright/test");

test.use({ serviceWorkers: "block" });
test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-08-12T12:00:00"));
});

test("an offline status replaces a leftover one-off notice in the settings dialog", async ({ page }) => {
  await page.goto("/index.html");
  await page.waitForSelector("#dayGrid .day-cell");
  await page.evaluate(() => {
    syncEngine.isEnabled = () => true;
    setSyncNotice("Link kopiert – zum Verschicken einfügen.");
    syncEngine.status = () => ({ state: "offline" });
    syncEngine.lastSyncAt = () => null;
    onSyncStateChange();
  });
  await expect(page.locator("#syncStatus")).toContainText("Offline");
});
