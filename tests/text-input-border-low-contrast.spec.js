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

// Migrated with the settings sheet: the name fields there are iOS inline
// fields in a grouped row (no box of their own), so the bordered field
// this guards was the note dialog's. Migrated again with the note sheet: its
// field is now an inline row too. What remains to guard: any text field that
// still draws a border keeps 3:1, and the note field is a labelled row the
// width of its card (the whole row is the field).
for (const scheme of ["light", "dark"]) {
  test(`text input border has 3:1 contrast in ${scheme} mode`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await open(page);
    await page.evaluate(() => openNoteDialog(new Date(2026, 7, 12)));
    const fields = await page.evaluate(() =>
      [...document.querySelectorAll('input[type="text"]')]
        .filter((i) => i.offsetParent !== null && parseFloat(getComputedStyle(i).borderTopWidth) > 0)
        .map((i) => ({ border: getComputedStyle(i).borderTopColor, bg: getComputedStyle(i.closest("dialog") || document.body).backgroundColor }))
    );
    for (const { border, bg } of fields) {
      const [a, b] = [luminance(rgb(border)), luminance(rgb(bg))];
      expect((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)).toBeGreaterThanOrEqual(3);
    }
    await expect(page.getByRole("textbox", { name: "Notiz" })).toBeVisible();
    const widths = await page.evaluate(() => {
      const input = document.getElementById("noteInput");
      return { input: input.getBoundingClientRect().width, card: input.closest(".group-card").getBoundingClientRect().width };
    });
    expect(widths.input).toBeGreaterThan(widths.card - 40);
  });
}
