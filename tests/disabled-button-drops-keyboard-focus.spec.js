const { test, expect } = require("@playwright/test");

test.use({ serviceWorkers: "block" });
test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-08-12T12:00:00"));
});

async function open(page) {
  await page.goto("/index.html");
  await page.waitForSelector("#dayGrid .day-cell");
}

const focused = (page) => page.evaluate(() => document.activeElement.id || document.activeElement.tagName);

test("Undo keeps focus in the page when it empties the stack", async ({ page }) => {
  await open(page);
  await page.locator('.day-cell[data-date="2026-08-05"]').click();
  await page.locator("#undoBtn").focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#undoBtn")).toBeDisabled();
  expect(await focused(page)).not.toBe("BODY");
});

test("Heute keeps focus in the page once it disables itself", async ({ page }) => {
  await open(page);
  await page.click("#nextMonth");
  await expect(page.locator("#todayBtn")).toBeEnabled();
  await page.locator("#todayBtn").focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#todayBtn")).toBeDisabled();
  expect(await focused(page)).not.toBe("BODY");
});
