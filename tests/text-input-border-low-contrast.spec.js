const { test, expect } = require("@playwright/test");

test.use({ serviceWorkers: "block" });
test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-08-12T12:00:00"));
});

async function open(page) {
  await page.goto("/index.html");
  await page.waitForSelector("#dayGrid .day-cell");
}

function luminance([r, g, b]) {
  return [r, g, b]
    .map((c) => c / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)))
    .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
}
const rgb = (str) => str.match(/[\d.]+/g).slice(0, 3).map(Number);

for (const scheme of ["light", "dark"]) {
  test(`text input border has 3:1 contrast in ${scheme} mode`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await open(page);
    const { border, bg } = await page.evaluate(() => {
      const style = getComputedStyle(document.getElementById("p1NameInput"));
      return { border: style.borderTopColor, bg: style.backgroundColor };
    });
    const [a, b] = [luminance(rgb(border)), luminance(rgb(bg))];
    expect((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)).toBeGreaterThanOrEqual(3);
  });
}
