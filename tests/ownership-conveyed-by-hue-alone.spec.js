// OWNER DECISION (deliberate trade-off): a day's owner is conveyed by fill
// color plus the cell's aria-label (describeCell()/applyOwnerVisual()). The
// cells intentionally show NO visible initials/glyph (.owner-mark was
// removed): the letters were redundant with the fill and cluttered the grid.
// The resulting WCAG 1.4.1 "Use of Color" limitation for sighted users who
// cannot distinguish the two colors is knowingly accepted; screen-reader
// users still get the owner via the aria-label. Anyone who needs a non-color
// cue can opt in per device via Einstellungen > Barrierefreiheit >
// "Barrierefreiheit-Hilfen", which brings the initials back (see
// a11y-aids-opt-in.spec.js).
// This test pins the default-OFF decision: no .owner-mark / extra visible
// text in cells, and the aria-label names the owner.
const { test, expect } = require("@playwright/test");

// These specs derive dates from "today"; pin the clock so they keep passing
// no matter when they run.
test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-08-12T12:00:00"));
});

test.use({ serviceWorkers: "block" });

// Two colors picked so that R*0.2126 + G*0.7152 + B*0.0722 (the coefficients
// the CSS/Canvas "grayscale" filter and WCAG relative-luminance formula both
// use to collapse RGB to a single perceived-brightness value) come out
// almost identical, even though the hues themselves — a warm gold-brown vs.
// a cool lavender-blue — are obviously different to someone with typical
// color vision. Under any form of hue-blind viewing (grayscale, most color
// vision deficiencies), these two are effectively the same shade of gray.
const P1_COLOR = "#B4963E"; // gold/brown, luma ~150.0
const P2_COLOR = "#7896EE"; // lavender/blue, luma ~150.0

test("owner is conveyed by color + aria-label only: no visible initials in cells", async ({ page }) => {
  await page.goto("/index.html");
  const keys = { p1: "2026-08-03", p2: "2026-08-17", both: "2026-08-20" };
  await page.evaluate(
    ({ keys, p1Color, p2Color }) => {
      localStorage.setItem("kk.entries", JSON.stringify({ [keys.p1]: "p1", [keys.p2]: "p2", [keys.both]: "both" }));
      localStorage.setItem("kk.notes", "{}");
      localStorage.setItem("kk.splitOrder", "{}");
      const existing = JSON.parse(localStorage.getItem("kk.settings") || "{}");
      localStorage.setItem(
        "kk.settings",
        JSON.stringify({ ...existing, p1Name: "Anna", p2Name: "Ben", p1Color, p2Color })
      );
    },
    { keys, p1Color: P1_COLOR, p2Color: P2_COLOR }
  );
  await page.reload();
  await page.waitForSelector("#dayGrid .day-cell");

  const names = { p1: "Anna", p2: "Ben", both: "Anna" };
  for (const owner of ["p1", "p2", "both"]) {
    const cell = page.locator(`.day-cell[data-date="${keys[owner]}"]`);
    await expect(cell).toHaveClass(new RegExp(`\\b${owner}\\b`));
    await expect(cell.locator(".owner-mark")).toHaveCount(0);
    // Only the day number is visible text.
    const text = (await cell.evaluate((c) => c.textContent)).trim();
    expect(text).toMatch(/^\d+$/);
    await expect(cell).toHaveAttribute("aria-label", new RegExp(names[owner]));
  }
  const bothLabel = await page.locator(`.day-cell[data-date="${keys.both}"]`).getAttribute("aria-label");
  expect(bothLabel).toMatch(/Ben/);
});
