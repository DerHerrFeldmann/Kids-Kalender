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

test("R1: on a split day with a note, the dot is stacked above wide initials at 320px", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await seed(page, {
    entries: { "2026-08-05": "both" },
    notes: { "2026-08-05": "x" },
    settings: { p1Name: "Moritz", p2Name: "Wiebke" },
  });
  const cell = page.locator('.day-cell[data-date="2026-08-05"]');
  const m = await cell.locator(".owner-mark").boundingBox();
  const d = await cell.locator(".note-dot").boundingBox();
  const c = await cell.boundingBox();
  const overlap = m.x < d.x + d.width && d.x < m.x + m.width && m.y < d.y + d.height && d.y < m.y + m.height;
  expect(overlap).toBe(false);
  // Base triangle lies below the top-left/bottom-right diagonal: y/h > x/w.
  const fx = (d.x + d.width - c.x) / c.width;
  const fy = (d.y - c.y) / c.height;
  expect(fy).toBeGreaterThan(fx);
});

test("R6: share canvas draws owner initials at x+10 like the day number", async ({ page }) => {
  await seed(page, { entries: { "2026-08-05": "p1" } });
  const calls = await drawAndRecord(page);
  const nums = calls.filter((c) => c.k === "text" && c.text === "5");
  const marks = calls.filter((c) => c.k === "text" && c.text !== "5" && /^[A-ZÄÖÜ]{1,2}$/.test(c.text) && c.text !== "5");
  const num = nums[0];
  expect(num).toBeTruthy();
  const mark = marks.find((c) => Math.abs(c.x - num.x) < 4);
  expect(mark && mark.x).toBe(num.x);
});

test("R1b: share canvas stacks the split-day dot above the initials", async ({ page }) => {
  await seed(page, { entries: { "2026-08-05": "both" }, notes: { "2026-08-05": "x" } });
  const calls = await drawAndRecord(page);
  const num = calls.find((c) => c.k === "text" && c.text === "5");
  // Dot sits at the left (same column as number/initials), not near the right edge.
  const dot = calls.find((c) => c.k === "arc" && c.x >= num.x && c.y > num.y + 24 && c.y < num.y + 200);
  expect(dot).toBeTruthy();
  expect(dot.x).toBeLessThan(num.x + 20);
});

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
    const b = document.getElementById("notesHintDismiss").getBoundingClientRect();
    const lh = parseFloat(getComputedStyle(h).lineHeight) || parseFloat(getComputedStyle(h).fontSize) * 1.3;
    return { hintH: h.getBoundingClientRect().height, btnH: b.height, lh };
  });
  expect(r.btnH).toBeGreaterThanOrEqual(44);
  expect(r.hintH).toBeLessThanOrEqual(r.lh * 3 + 12);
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

test("R5: color input swatch fills the well with no inner padding or border", async ({ page }) => {
  await page.goto("/index.html");
  await page.click("#settingsBtn");
  const s = await page.evaluate(() => {
    const el = document.querySelector('#settingsDialog input[type="color"]');
    const w = getComputedStyle(el, "::-webkit-color-swatch-wrapper");
    const sw = getComputedStyle(el, "::-webkit-color-swatch");
    return { pad: w.paddingTop, border: sw.borderTopWidth, radius: sw.borderTopLeftRadius };
  });
  expect(s).toEqual({ pad: "0px", border: "0px", radius: "10px" });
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
