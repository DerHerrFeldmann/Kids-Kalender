// The conflict dialog must show what each side has, not just the dates.
const { test, expect } = require("@playwright/test");

test.use({ serviceWorkers: "block" });
test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-08-12T12:00:00"));
  await page.goto("/index.html");
  await page.waitForSelector("#dayGrid .day-cell");
});

test("lists mine and theirs per date, including notes", async ({ page }) => {
  await page.evaluate(() => {
    window.__choice = resolveSyncConflicts([
      { key: "d:2026-08-14", mine: { o: "p1" }, theirs: { o: "both", n: "Arzt" } },
      { key: "d:2026-08-15", mine: null, theirs: { o: "p2" } },
    ]);
  });
  const text = page.locator("#conflictDialogText");
  await expect(text).toContainText("deine: Papa");
  await expect(text).toContainText("andere: Papa und Mama");
  await expect(text).toContainText("Arzt");
  await expect(text).toContainText("deine: nicht zugeteilt");
  await expect(text).toContainText("andere: Mama");
});

// Alert redesign: two long labels stack; keeping the other change is the
// bold safe default and comes last, where an iOS alert puts its cancel.
test("the keep-theirs button is named Andere Änderung behalten, bold and last", async ({ page }) => {
  const theirs = page.locator('#conflictDialog button[value="theirs"]');
  await expect(theirs).toHaveText("Andere Änderung behalten");
  await expect(page.locator('#conflictDialog button[value="mine"]')).toHaveText("Meine Änderung behalten");
  await expect(page.locator("#conflictDialog")).toHaveClass(/stacked/);
  expect(await theirs.evaluate((b) => b === b.parentElement.lastElementChild && getComputedStyle(b).fontWeight)).toBe("600");
});

test("a settings conflict reads 'Namen und Farben', not a bare 'Einstellungen'", async ({ page }) => {
  await page.evaluate(() => {
    window.__choice = resolveSyncConflicts([{ key: "settings", mine: {}, theirs: {} }]);
  });
  await expect(page.locator("#conflictDialogText")).toContainText("Namen und Farben");
  await expect(page.locator("#conflictDialogText")).not.toContainText("Einstellungen");
});

test("Escape keeps the other change", async ({ page }) => {
  await page.evaluate(() => {
    window.__choice = resolveSyncConflicts([{ key: "d:2026-08-14", mine: { o: "p1" }, theirs: { o: "p2" } }]);
  });
  await expect(page.locator("#conflictDialog")).toHaveJSProperty("open", true);
  await page.keyboard.press("Escape");
  expect(await page.evaluate(() => window.__choice)).toBe("theirs");
});
