// Originally: "the weekday band inverts its light/dark relationship to the
// card in dark mode". Migrated with the iOS weekday header: there is no band
// any more ("Mo Di Mi …" sits directly on the card), so a band-vs-card
// luminance comparison is meaningless. The underlying intent — the weekday
// header keeps the same role in both colour schemes instead of inverting —
// is now pinned on the labels: in light AND dark mode they are secondary
// text (less contrast than the primary --ink on the same card) yet still
// readable (>= 4.5:1), and the header draws no background of its own.
const { test } = require("@playwright/test");
const assert = require("node:assert");

test.use({ serviceWorkers: "block" });

function parseRgb(str) {
  const m = str.match(/rgba?\(([^)]+)\)/);
  assert.ok(m, `unexpected color format: ${str}`);
  const parts = m[1].split(",").map((s) => parseFloat(s.trim()));
  return { r: parts[0], g: parts[1], b: parts[2] };
}

function relativeLuminance({ r, g, b }) {
  const srgb = [r, g, b].map((c) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * srgb[0] + 0.7152 * srgb[1] + 0.0722 * srgb[2];
}

function contrast(a, b) {
  const [l1, l2] = [relativeLuminance(parseRgb(a)), relativeLuminance(parseRgb(b))].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
}

async function read(page, scheme) {
  await page.emulateMedia({ colorScheme: scheme });
  await page.goto("/index.html");
  await page.waitForSelector(".weekday-row span");
  return page.evaluate(() => {
    const row = document.querySelector(".weekday-row");
    const card = row.closest(".calendar-card");
    return {
      rowBg: getComputedStyle(row).backgroundColor,
      label: getComputedStyle(row.querySelector("span")).color,
      ink: getComputedStyle(document.body).color,
      card: getComputedStyle(card).backgroundColor,
    };
  });
}

for (const scheme of ["light", "dark"]) {
  test(`weekday header labels are readable secondary text on the card, no band (${scheme})`, async ({ page }) => {
    const c = await read(page, scheme);
    console.log(scheme, c);
    assert.strictEqual(c.rowBg, "rgba(0, 0, 0, 0)", "the weekday header should not paint a band of its own");
    const label = contrast(c.label, c.card);
    const ink = contrast(c.ink, c.card);
    assert.ok(label >= 4.5, `weekday labels ${c.label} on ${c.card}: ${label.toFixed(2)}:1 < 4.5:1`);
    assert.ok(label < ink, `weekday labels (${label.toFixed(2)}:1) should be secondary to --ink (${ink.toFixed(2)}:1)`);
  });
}
