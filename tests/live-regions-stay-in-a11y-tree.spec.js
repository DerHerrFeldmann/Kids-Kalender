// role=status live regions must exist before their text changes, otherwise
// screen readers may not announce it: they stay un-`hidden` and are only
// collapsed visually while empty.
const { test, expect } = require("@playwright/test");

test.use({ serviceWorkers: "block" });
test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-08-12T12:00:00"));
  await page.goto("/index.html");
  await page.waitForSelector("#dayGrid .day-cell");
});

for (const id of ["readOnlyNote", "syncStatus"]) {
  test(`#${id} is never hidden-attributed, collapsed when empty, visible with text`, async ({ page }) => {
    const el = page.locator(`#${id}`);
    await page.evaluate(() => document.getElementById("settingsDialog").showModal()); // #syncStatus lives in it
    await expect(el).not.toHaveAttribute("hidden", /.*/);
    expect(await el.evaluate((n) => n.getBoundingClientRect().height)).toBeLessThanOrEqual(1);
    await page.evaluate(() => {
      syncEngine.isEnabled = () => true;
      syncEngine.role = () => "read";
      syncEngine.isReadOnly = () => syncEngine.isEnabled() && syncEngine.role() === "read";
      syncEngine.status = () => ({ state: "offline" });
      syncEngine.lastSyncAt = () => null;
      onSyncStateChange();
    });
    await expect(el).not.toHaveAttribute("hidden", /.*/);
    await expect(el).not.toBeEmpty();
    expect(await el.evaluate((n) => n.getBoundingClientRect().height)).toBeGreaterThan(0);
  });
}
