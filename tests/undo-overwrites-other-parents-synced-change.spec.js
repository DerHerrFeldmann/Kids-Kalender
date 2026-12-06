const { test, expect } = require("@playwright/test");

test.use({ serviceWorkers: "block" });
test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-08-12T12:00:00"));
});

test("a remote change to a day drops that day's undo record", async ({ page }) => {
  await page.goto("/index.html");
  await page.waitForSelector("#dayGrid .day-cell");
  await page.locator('.day-cell[data-date="2026-08-05"]').click();
  await expect(page.locator("#undoBtn")).toBeEnabled();
  // The other parent changes the same day; the pull applies it.
  await page.evaluate(() => syncApply([{ key: "d:2026-08-05", value: { o: "p2" } }]));
  await expect(page.locator("#undoBtn")).toBeDisabled();
  expect(await page.evaluate(() => state.entries["2026-08-05"])).toBe("p2");
});

test("a remote change to another day keeps the undo record", async ({ page }) => {
  await page.goto("/index.html");
  await page.waitForSelector("#dayGrid .day-cell");
  await page.locator('.day-cell[data-date="2026-08-05"]').click();
  await page.evaluate(() => syncApply([{ key: "d:2026-08-06", value: { o: "p2" } }]));
  await expect(page.locator("#undoBtn")).toBeEnabled();
});
