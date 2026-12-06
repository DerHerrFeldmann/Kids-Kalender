const { test, expect } = require("@playwright/test");

test.use({ serviceWorkers: "block" });
test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-08-12T12:00:00"));
});

async function open(page) {
  await page.goto("/index.html");
  await page.waitForSelector("#dayGrid .day-cell");
}

test("the tap/long-press hint is not shown on a read-only device", async ({ page }) => {
  await open(page);
  await page.evaluate(() => {
    document.body.classList.add("read-only");
    document.getElementById("notesHint").hidden = false;
  });
  await expect(page.locator("#notesHint")).toBeHidden();
});
