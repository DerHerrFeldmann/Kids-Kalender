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

test("the keep-theirs button is named Andere Version behalten", async ({ page }) => {
  await expect(page.locator('#conflictDialog button[value="theirs"]')).toHaveText("Andere Version behalten");
});
