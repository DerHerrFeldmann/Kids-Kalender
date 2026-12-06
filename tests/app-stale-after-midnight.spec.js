const { test, expect } = require("@playwright/test");

test.use({ serviceWorkers: "block" });

test("the today marker moves on when the app resumes on the next day", async ({ page }) => {
  await page.clock.install({ time: new Date("2026-08-12T23:50:00") });
  await page.goto("/index.html");
  await page.waitForSelector("#dayGrid .day-cell");
  await expect(page.locator(".day-cell.today")).toHaveAttribute("data-date", "2026-08-12");
  await page.clock.setFixedTime(new Date("2026-08-13T00:10:00"));
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(page.locator(".day-cell.today")).toHaveAttribute("data-date", "2026-08-13");
});
