const { test, expect } = require("@playwright/test");

test.use({ serviceWorkers: "block" });
test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-08-12T12:00:00"));
});

async function open(page) {
  await page.goto("/index.html");
  await page.waitForSelector("#dayGrid .day-cell");
}

test("a keyboard-focused day cell is lifted above its neighbours with an inset ring", async ({ page }) => {
  await open(page);
  for (let i = 0; i < 40; i++) {
    await page.keyboard.press("Tab");
    if (await page.evaluate(() => document.activeElement.classList.contains("day-cell"))) break;
  }
  const { zIndex, offset } = await page.evaluate(() => {
    const style = getComputedStyle(document.activeElement);
    return { zIndex: style.zIndex, offset: style.outlineOffset };
  });
  expect(zIndex).toBe("1");
  expect(offset).toBe("-2px");
});
