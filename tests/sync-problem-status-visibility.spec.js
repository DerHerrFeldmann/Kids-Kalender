// Sync problems must be visible on the main screen for parents too, and a
// read-only device must not be told that "changes are being sent".
const { test, expect } = require("@playwright/test");

test.use({ serviceWorkers: "block" });
test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-08-12T12:00:00"));
  await page.goto("/index.html");
  await page.waitForSelector("#dayGrid .day-cell");
});

async function stubSync(page, { role, state, last = null }) {
  await page.evaluate(
    ({ role, state, last }) => {
      syncEngine.isEnabled = () => true;
      syncEngine.role = () => role;
      syncEngine.isReadOnly = () => syncEngine.isEnabled() && syncEngine.role() === "read";
      syncEngine.status = () => ({ state });
      syncEngine.lastSyncAt = () => last;
      onSyncStateChange();
    },
    { role, state, last }
  );
}

test("a parent sees an offline problem on the main screen and keeps the brush bar", async ({ page }) => {
  await stubSync(page, { role: "write", state: "offline" });
  await expect(page.locator("#readOnlyNote")).toBeVisible();
  await expect(page.locator("#readOnlyNote")).toContainText("Offline");
  await expect(page.locator(".brush-group")).toBeVisible();
});

test("a parent without a problem sees no status line on the main screen", async ({ page }) => {
  await stubSync(page, { role: "write", state: "idle" });
  await expect(page.locator("#readOnlyNote")).toBeHidden();
});

test("a read-only device offline is not told that changes are being sent", async ({ page }) => {
  await stubSync(page, { role: "read", state: "offline", last: "2026-08-12T10:30:00.000Z" });
  const note = page.locator("#readOnlyNote");
  await expect(note).toContainText("Offline");
  await expect(note).not.toContainText("Änderungen werden gesendet");
  await expect(note).toContainText("Stand");
});
