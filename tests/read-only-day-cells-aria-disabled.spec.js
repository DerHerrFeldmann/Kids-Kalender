// Read-only: empty days are inert (aria-disabled, no shortcut hint); days with
// a note still open it via Space and Enter. State follows the read-only flag.
const { test, expect } = require("@playwright/test");

test.use({ serviceWorkers: "block" });
test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-08-12T12:00:00"));
  await page.goto("/index.html");
  await page.waitForSelector("#dayGrid .day-cell");
  await page.evaluate(() => {
    state.notes["2026-08-10"] = "Arzt";
    render();
  });
});

function setReadOnly(page, on) {
  return page.evaluate((on) => {
    syncEngine.isEnabled = () => on;
    syncEngine.role = () => "read";
    syncEngine.isReadOnly = () => syncEngine.isEnabled() && syncEngine.role() === "read";
    syncEngine.status = () => ({ state: "idle" });
    syncEngine.lastSyncAt = () => null;
    onSyncStateChange();
  }, on);
}

const cell = (page, d) => page.locator(`.day-cell[data-date="${d}"]`);

test("read-only: empty day is aria-disabled without keyshortcut, noted day keeps it", async ({ page }) => {
  await setReadOnly(page, true);
  await expect(cell(page, "2026-08-11")).toHaveAttribute("aria-disabled", "true");
  await expect(cell(page, "2026-08-11")).not.toHaveAttribute("aria-keyshortcuts", /.*/);
  await expect(cell(page, "2026-08-10")).not.toHaveAttribute("aria-disabled", "true");
  await expect(cell(page, "2026-08-10")).toHaveAttribute("aria-keyshortcuts", /Space/);
});

test("leaving read-only restores the cells", async ({ page }) => {
  await setReadOnly(page, true);
  await setReadOnly(page, false);
  await expect(cell(page, "2026-08-11")).not.toHaveAttribute("aria-disabled", "true");
  await expect(cell(page, "2026-08-11")).toHaveAttribute("aria-keyshortcuts", "Space");
});

for (const key of ["Space", "Enter"]) {
  test(`read-only: ${key} on a noted day opens the note`, async ({ page }) => {
    await setReadOnly(page, true);
    await cell(page, "2026-08-10").focus();
    await page.keyboard.press(key);
    await expect(page.locator("#noteDialog")).toBeVisible();
  });
}
