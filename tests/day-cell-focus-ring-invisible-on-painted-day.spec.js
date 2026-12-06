const { test, expect } = require("@playwright/test");

test.use({ serviceWorkers: "block" });
test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-08-12T12:00:00"));
});

function luminance([r, g, b]) {
  return [r, g, b]
    .map((c) => c / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)))
    .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
}
const rgb = (str) => str.match(/[\d.]+/g).slice(0, 3).map(Number);

for (const scheme of ["light", "dark"]) {
  test(`focus ring on a painted day has 3:1 contrast against its fill in ${scheme} mode`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto("/index.html");
    await page.evaluate(() =>
      localStorage.setItem("kk.entries", JSON.stringify({ "2026-08-05": "p1", "2026-08-06": "p2" }))
    );
    await page.reload();
    await page.waitForSelector("#dayGrid .day-cell");
    await page.keyboard.press("Shift");

    for (const date of ["2026-08-05", "2026-08-06"]) {
      const cell = page.locator(`.day-cell[data-date="${date}"]`);
      await cell.focus();
      const { ring, fill, visible } = await cell.evaluate((el) => {
        const style = getComputedStyle(el);
        return { ring: style.outlineColor, fill: style.backgroundColor, visible: el.matches(":focus-visible") };
      });
      expect(visible).toBe(true);
      const [a, b] = [luminance(rgb(ring)), luminance(rgb(fill))];
      expect((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)).toBeGreaterThanOrEqual(3);
    }
  });
}
