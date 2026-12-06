const { test, expect } = require("@playwright/test");

test.use({ serviceWorkers: "block" });
test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-08-12T12:00:00"));
});

async function seed(page, { entries = {}, notes = {}, settings = {} } = {}) {
  await page.goto("/index.html");
  await page.evaluate(
    ([e, n, s]) => {
      localStorage.setItem("kk.entries", JSON.stringify(e));
      localStorage.setItem("kk.notes", JSON.stringify(n));
      localStorage.setItem("kk.settings", JSON.stringify(s));
    },
    [entries, notes, settings]
  );
  await page.reload();
  await page.waitForSelector("#dayGrid .day-cell");
}

// Runs drawCalendarToCanvas() and records the fillText/arc calls.
function drawAndRecord(page) {
  return page.evaluate(() => {
    const p = CanvasRenderingContext2D.prototype;
    const orig = { fillText: p.fillText, arc: p.arc };
    const calls = [];
    p.fillText = function (text, x, y) {
      calls.push({ k: "text", text, x, y });
      return orig.fillText.apply(this, arguments);
    };
    p.arc = function (x, y) {
      calls.push({ k: "arc", x, y });
      return orig.arc.apply(this, arguments);
    };
    drawCalendarToCanvas(document.getElementById("shareCanvas"));
    Object.assign(p, orig);
    return calls;
  });
}

test("R1: on a split day with a note, the dot stays clear of the diagonal at 320px with long names", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await seed(page, {
    entries: { "2026-08-05": "both" },
    notes: { "2026-08-05": "x" },
    settings: { p1Name: "Moritz", p2Name: "Wiebke" },
  });
  const cell = page.locator('.day-cell[data-date="2026-08-05"]');
  const d = await cell.locator(".note-dot").boundingBox();
  const c = await cell.boundingBox();
  // Base triangle lies below the top-left/bottom-right diagonal: y/h > x/w.
  const fx = (d.x + d.width - c.x) / c.width;
  const fy = (d.y - c.y) / c.height;
  expect(fy).toBeGreaterThan(fx);
});

test("R1b: share canvas puts the split-day dot left of the corner, inside the base triangle", async ({ page }) => {
  await seed(page, { entries: { "2026-08-05": "both" }, notes: { "2026-08-05": "x" } });
  const calls = await drawAndRecord(page);
  const num = calls.find((c) => c.k === "text" && c.text === "5");
  const dot = calls.find((c) => c.k === "arc");
  expect(dot).toBeTruthy();
  // Cell is 108 wide: the plain corner dot sits at x0+94; the split dot is shifted left of it.
  expect(dot.x - (num.x - 10)).toBeLessThan(94);
});

// Migrated with the tip-card redesign (title + sentence + ✕): the card is
// legitimately taller than three lines of the old one-line banner, so the
// intent is now stated directly — the 44px close target must not make the
// card taller than its text plus padding.
test("R2: the notes hint is about as tall as its text despite the 44px dismiss target", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto("/index.html");
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.waitForSelector("#dayGrid .day-cell");
  const hint = page.locator("#notesHint");
  await expect(hint).toBeVisible();
  const r = await page.evaluate(() => {
    const h = document.getElementById("notesHint");
    const cs = getComputedStyle(h);
    const b = document.getElementById("notesHintDismiss").getBoundingClientRect();
    const text = h.querySelector(".tip-body").getBoundingClientRect().height;
    return {
      hintH: h.getBoundingClientRect().height,
      btnH: b.height,
      textPlusPadding: text + parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom),
    };
  });
  expect(r.btnH).toBeGreaterThanOrEqual(44);
  expect(r.hintH).toBeLessThanOrEqual(r.textPlusPadding + 1);
});

test("R4: keyboard-opening settings shows no UA focus ring around the dialog", async ({ page }) => {
  await page.goto("/index.html");
  await page.waitForSelector("#dayGrid .day-cell");
  await page.locator("#settingsBtn").focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#settingsDialog")).toBeVisible();
  const o = await page.evaluate(() => {
    const d = document.getElementById("settingsDialog");
    return { focused: document.activeElement === d, style: getComputedStyle(d).outlineStyle };
  });
  expect(o.focused).toBe(true);
  expect(o.style).toBe("none");
});

// Migrated with the settings sheet: the color well is now an iOS color
// circle — a 28px swatch (8px wrapper padding) inside a 44px hit target,
// with a hairline so a pastel stays visible on the white row.
test("R5: color input is a 28px circle inside a 44px target", async ({ page }) => {
  await page.goto("/index.html");
  await page.click("#settingsBtn");
  // getComputedStyle() can't read the swatch pseudo-elements, so their
  // rules are read from the stylesheet; the well itself is measured.
  const s = await page.evaluate(() => {
    const el = document.querySelector('#settingsDialog input[type="color"]');
    const cs = getComputedStyle(el);
    const rules = [...document.styleSheets].flatMap((sh) => [...sh.cssRules]);
    const rule = (sel) => rules.find((r) => r.selectorText && r.selectorText.endsWith(sel))?.style;
    const r = el.getBoundingClientRect();
    return {
      w: r.width,
      h: r.height,
      pad: cs.paddingTop,
      border: cs.borderTopWidth,
      radius: cs.borderTopLeftRadius,
      wrapperPad: rule("::-webkit-color-swatch-wrapper").padding,
      swatchRadius: rule("::-webkit-color-swatch").borderRadius,
    };
  });
  expect(s).toEqual({
    w: 44,
    h: 44,
    pad: "0px",
    border: "0px",
    radius: "50%",
    wrapperPad: "var(--space-2)", // 8px: 44 - 2 * 8 = a 28px circle
    swatchRadius: "50%",
  });
});

test("B1: two 20-char names at 320px do not overflow the page horizontally", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  const entries = {};
  for (let d = 1; d <= 31; d++) entries[`2026-08-${String(d).padStart(2, "0")}`] = d <= 13 ? "p1" : "p2";
  await seed(page, { entries, settings: { p1Name: "A".repeat(20), p2Name: "B".repeat(20) } });
  const w = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
  expect(w.sw).toBeLessThanOrEqual(w.cw);
});

test("B1: normal names at 360px keep each chip on a single line", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  const entries = {};
  for (let d = 1; d <= 31; d++) entries[`2026-08-${String(d).padStart(2, "0")}`] = d <= 13 ? "p1" : "p2";
  await seed(page, { entries });
  const lines = await page.evaluate(() =>
    ["#handoverLabel", "#p1StatLabel", "#p2StatLabel"].map((s) => {
      const range = document.createRange();
      range.selectNodeContents(document.querySelector(s));
      return range.getClientRects().length;
    })
  );
  expect(lines).toEqual([1, 1, 1]);
});

test("B4: the sync-problem note gets its own full-width line above the brush group", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await seed(page);
  await page.evaluate(() => {
    document.getElementById("readOnlyNote").textContent = "Keine Verbindung - Änderungen werden später gesendet";
  });
  const r = await page.evaluate(() => {
    const n = document.getElementById("readOnlyNote").getBoundingClientRect();
    const g = document.querySelector(".brush-group").getBoundingClientRect();
    const bar = document.querySelector(".brush-bar").getBoundingClientRect();
    return { nw: n.width, nh: n.height, nBottom: n.bottom, gTop: g.top, bar: bar.width };
  });
  expect(r.nBottom).toBeLessThanOrEqual(r.gTop);
  expect(r.nw).toBeGreaterThan(200);
  expect(r.nh).toBeLessThan(50);
});

test("B4: an empty note does not move the brush group", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await seed(page);
  const top = await page.evaluate(() => document.querySelector(".brush-group").getBoundingClientRect().top);
  const h = await page.evaluate(() => document.querySelector(".brush-bar").getBoundingClientRect().height);
  expect(h).toBeLessThan(110);
  expect(top).toBeGreaterThan(0);
});
