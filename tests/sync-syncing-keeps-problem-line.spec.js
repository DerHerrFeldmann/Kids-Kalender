// Every poll flips the status to "syncing" first. That must not clear (and so
// re-announce) a standing problem line; only a success clears it.
const { test, expect } = require("@playwright/test");

test.use({ serviceWorkers: "block" });
test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-08-12T12:00:00"));
  await page.goto("/index.html");
  await page.waitForSelector("#dayGrid .day-cell");
});

const setState = (page, state) =>
  page.evaluate((state) => {
    syncEngine.isEnabled = () => true;
    syncEngine.role = () => "write";
    syncEngine.isReadOnly = () => syncEngine.isEnabled() && syncEngine.role() === "read";
    syncEngine.status = () => ({ state });
    syncEngine.lastSyncAt = () => null;
    onSyncStateChange();
  }, state);

test("syncing keeps the problem line untouched until success", async ({ page }) => {
  await setState(page, "offline");
  await expect(page.locator("#readOnlyNote")).toContainText("Offline");
  await page.evaluate(() => {
    window.mutations = 0;
    new MutationObserver((m) => (window.mutations += m.length)).observe(document.getElementById("readOnlyNote"), {
      childList: true,
      characterData: true,
      subtree: true,
    });
  });
  await setState(page, "syncing");
  await setState(page, "offline");
  await expect(page.locator("#readOnlyNote")).toContainText("Offline");
  expect(await page.evaluate(() => window.mutations)).toBe(0);
  await setState(page, "syncing");
  await setState(page, "idle");
  await expect(page.locator("#readOnlyNote")).toBeHidden();
});
