// Read-only viewers tapping a day with a note open it (like Enter/Space do);
// an empty day stays a no-op.
const { test, expect } = require("@playwright/test");

test.use({ serviceWorkers: "block" });
test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-08-12T12:00:00"));
  await page.goto("/index.html");
  await page.waitForSelector("#dayGrid .day-cell");
  await page.evaluate(() => {
    state.notes["2026-08-10"] = "Arzt";
    render();
    syncEngine.isEnabled = () => true;
    syncEngine.role = () => "read";
    syncEngine.isReadOnly = () => syncEngine.isEnabled() && syncEngine.role() === "read";
    syncEngine.status = () => ({ state: "idle" });
    syncEngine.lastSyncAt = () => null;
    onSyncStateChange();
  });
});

test("tapping a noted day opens the note read-only", async ({ page }) => {
  await page.click('.day-cell[data-date="2026-08-10"]');
  await expect(page.locator("#noteDialog")).toHaveJSProperty("open", true);
  await expect(page.locator("#noteInput")).toHaveValue("Arzt");
});

test("tapping an empty day does nothing", async ({ page }) => {
  await page.click('.day-cell[data-date="2026-08-11"]', { force: true });
  await expect(page.locator("#noteDialog")).toHaveJSProperty("open", false);
});
