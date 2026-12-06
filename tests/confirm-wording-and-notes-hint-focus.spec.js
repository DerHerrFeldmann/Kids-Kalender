// Import-month wording mirrors restore when the calendar is online, the
// "Kalender öffnen?" confirm is styled as destructive, and dismissing the
// notes hint keeps keyboard focus in the page.
const { test, expect } = require("@playwright/test");

test.use({ serviceWorkers: "block" });
test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-08-12T12:00:00"));
  await page.goto("/index.html");
  await page.waitForSelector("#dayGrid .day-cell");
});

const payload = Buffer.from(JSON.stringify({ y: 2026, m: 8, entries: { "2026-08-05": "p1" } })).toString("base64url");

// Wording: "gemeinsamer Kalender", like the settings sheet, not "Online-Kalender".
test("import dialog mentions the shared calendar when sync is enabled", async ({ page }) => {
  await page.evaluate(() => {
    syncEngine.isEnabled = () => true;
    syncEngine.role = () => "write";
    syncEngine.isReadOnly = () => syncEngine.isEnabled() && syncEngine.role() === "read";
  });
  await page.evaluate((p) => (location.hash = `#share=${p}`), payload);
  await expect(page.locator("#importDialogText")).toContainText("Auch im gemeinsamen Kalender für alle mit dem Link.");
});

test("import dialog has no online wording without sync", async ({ page }) => {
  await page.evaluate((p) => (location.hash = `#share=${p}`), payload);
  await expect(page.locator("#importDialog")).toHaveJSProperty("open", true);
  await expect(page.locator("#importDialogText")).not.toContainText("gemeinsamen Kalender");
});

test("Kalender öffnen? confirm uses the danger style", async ({ page }) => {
  await page.evaluate(() => {
    state.entries["2026-08-05"] = "p1";
    location.hash = `#k=${"A".repeat(43)}`;
  });
  await expect(page.locator("#confirmDialog")).toHaveJSProperty("open", true);
  await expect(page.locator("#confirmDialogTitle")).toHaveText("Kalender öffnen?");
  await expect(page.locator("#confirmAcceptBtn")).toHaveClass(/danger/);
});

test("dismissing the notes hint keeps focus on a control", async ({ page }) => {
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.waitForSelector("#dayGrid .day-cell");
  await page.focus("#notesHintDismiss");
  await page.keyboard.press("Enter");
  await expect(page.locator("#notesHint")).toBeHidden();
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(false);
});
