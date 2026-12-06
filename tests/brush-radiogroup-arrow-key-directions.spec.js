// Radio pattern: Up/Left = previous, Down/Right = next, Home = first, End = last.
const { test, expect } = require("@playwright/test");

test.use({ serviceWorkers: "block" });

async function setup(page, start) {
  await page.goto("/index.html");
  await page.waitForSelector("#dayGrid .day-cell");
  await page.evaluate((b) => setActiveBrush(b), start);
  await page.locator(start === "p1" ? "#p1Brush" : "#p2Brush").focus();
}

const cases = [
  ["p1", "ArrowLeft", "p1"],
  ["p1", "ArrowUp", "p1"],
  ["p1", "ArrowRight", "p2"],
  ["p1", "ArrowDown", "p2"],
  ["p2", "ArrowLeft", "p1"],
  ["p2", "ArrowUp", "p1"],
  ["p2", "ArrowRight", "p2"],
  ["p2", "ArrowDown", "p2"],
  ["p2", "Home", "p1"],
  ["p1", "End", "p2"],
  ["p1", "Home", "p1"],
  ["p2", "End", "p2"],
];
for (const [start, key, expected] of cases) {
  test(`${key} on ${start} selects and focuses ${expected}`, async ({ page }) => {
    await setup(page, start);
    await page.keyboard.press(key);
    await expect(page.locator(`#${expected}Brush`)).toHaveAttribute("aria-checked", "true");
    await expect(page.locator(`#${expected}Brush`)).toBeFocused();
  });
}
