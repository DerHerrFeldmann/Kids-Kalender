const { test, expect } = require("@playwright/test");

test.use({ serviceWorkers: "block" });
test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-08-12T12:00:00"));
});

async function open(page) {
  await page.goto("/index.html");
  await page.waitForSelector("#dayGrid .day-cell");
}

async function seed(page, { entries = {}, notes = {}, settings = {} }) {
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

// Runs drawCalendarToCanvas() and records the fillText/fillRect/arc calls.
function drawAndRecord(page) {
  return page.evaluate(() => {
    const p = CanvasRenderingContext2D.prototype;
    const orig = { fillText: p.fillText, fillRect: p.fillRect, arc: p.arc };
    const calls = [];
    p.fillText = function (text, x, y) {
      calls.push({ k: "text", text, x, y, style: this.fillStyle });
      return orig.fillText.apply(this, arguments);
    };
    p.fillRect = function (x, y, w, h) {
      calls.push({ k: "rect", x, y, w, h, style: this.fillStyle });
      return orig.fillRect.apply(this, arguments);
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

test("the settings icon is a gear, not a sun", async ({ page }) => {
  await open(page);
  const lines = await page.locator("#settingsBtn svg line").count();
  expect(lines).toBe(0);
  expect(await page.locator("#settingsBtn svg path").count()).toBeGreaterThan(0);
  const box = await page.locator("#settingsBtn svg").boundingBox();
  expect([box.width, box.height]).toEqual([22, 22]);
});

test("all topbar icons share one stroke width, set in CSS", async ({ page }) => {
  await open(page);
  const { widths, attrs } = await page.evaluate(() => {
    const els = [...document.querySelectorAll(".topbar .icon-btn svg, .topbar .icon-btn svg *")];
    return {
      widths: [...new Set(els.map((e) => getComputedStyle(e).strokeWidth))],
      attrs: els.filter((e) => e.hasAttribute("stroke-width")).length,
    };
  });
  expect(widths).toEqual(["2px"]);
  expect(attrs).toBe(0);
});

test("shared image: the note dot on a split day keeps clear of the diagonal", async ({ page }) => {
  await seed(page, { entries: { "2026-08-05": "both" }, notes: { "2026-08-05": "x" } });
  const calls = await drawAndRecord(page);
  const num = calls.find((c) => c.k === "text" && c.text === "5");
  const x0 = num.x - 10;
  const y0 = num.y - 8;
  const w = 108;
  const h = 132;
  const dot = calls.find((c) => c.k === "arc");
  const dx = dot.x - x0;
  const dy = dot.y - y0;
  const dist = Math.abs(h * dx - w * dy) / Math.hypot(w, h);
  expect(dist).toBeGreaterThanOrEqual(15);
});

test("shared image: legend and light weekday band", async ({ page }) => {
  await seed(page, {
    entries: { "2026-08-05": "p1", "2026-08-06": "both" },
    settings: { p1Name: "Anna", p2Name: "Ben" },
  });
  const calls = await drawAndRecord(page);
  const texts = calls.filter((c) => c.k === "text").map((c) => c.text);
  expect(texts).toContain("Anna");
  expect(texts).toContain("Ben");
  expect(texts).not.toContain("A");
  expect(texts).not.toContain("AB");
  const rectStyles = calls.filter((c) => c.k === "rect").map((c) => c.style);
  expect(rectStyles).toContain("#ececf0");
  expect(rectStyles).not.toContain("#3a3a3f");
  const band = calls.find((c) => c.k === "rect" && c.style === "#ececf0");
  const wk = calls.find((c) => c.k === "text" && c.text === "MO");
  expect(wk.style).toBe("#5b5b60");
  expect(band).toBeTruthy();
});

function luminance(rgb) {
  const [r, g, b] = rgb.map((v) => {
    v /= 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

for (const scheme of ["light", "dark"]) {
  test(`danger confirm button is red with readable text (${scheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await open(page);
    const read = () =>
      page.evaluate(() => {
        const cs = getComputedStyle(document.getElementById("confirmAcceptBtn"));
        const probe = document.createElement("i");
        probe.style.color = getComputedStyle(document.documentElement).getPropertyValue("--danger");
        document.body.appendChild(probe);
        const danger = getComputedStyle(probe).color;
        probe.remove();
        return { bg: cs.backgroundColor, fg: cs.color, danger };
      });
    await page.evaluate(() => {
      window.__p = askConfirm({ title: "t", text: "x", accept: "Löschen", danger: true });
    });
    const d = await read();
    expect(d.bg).toBe(d.danger);
    const rgb = (s) => s.match(/\d+/g).slice(0, 3).map(Number);
    const [l1, l2] = [luminance(rgb(d.bg)), luminance(rgb(d.fg))].sort((a, b) => b - a);
    expect((l1 + 0.05) / (l2 + 0.05)).toBeGreaterThanOrEqual(4.5);
    await page.click('#confirmDialog button[value="cancel"], #confirmDialog button:not(#confirmAcceptBtn)');
    await page.evaluate(() => {
      window.__p = askConfirm({ title: "t", text: "x", accept: "OK" });
    });
    const n = await read();
    expect(n.bg).not.toBe(n.danger);
  });
}

test("note delete and restore confirmations are danger-styled", async ({ page }) => {
  await seed(page, { notes: { "2026-08-05": "Zahnarzt" } });
  await page.locator('.day-cell[data-date="2026-08-05"]').focus();
  await page.keyboard.press("Space");
  await page.click("#noteDeleteBtn");
  const bg = await page.evaluate(() => getComputedStyle(document.getElementById("confirmAcceptBtn")).backgroundColor);
  expect(bg).toBe("rgb(215, 0, 21)");
});

test("note dot on a split day stays in the base triangle at 320px with long names", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  await seed(page, { entries: { "2026-08-05": "both" }, notes: { "2026-08-05": "x" }, settings: { p1Name: "Moritz", p2Name: "Wiebke" } });
  const cell = page.locator('.day-cell[data-date="2026-08-05"]');
  const d = await cell.locator(".note-dot").boundingBox();
  const c = await cell.boundingBox();
  expect((d.y - c.y) / c.height).toBeGreaterThan((d.x + d.width - c.x) / c.width);
  expect(d.x + d.width).toBeLessThanOrEqual(c.x + c.width);
});

// Migrated with the settings sheet: its fields are now inline in grouped
// rows (no own corners; the color well is a circle), so the shared-radius
// check moves to the note dialog's field and buttons, and the sheet's
// group cards must all use one radius token.
test("inputs and buttons in one dialog share the same corner radius", async ({ page }) => {
  await open(page);
  await page.evaluate(() => openNoteDialog(new Date(2026, 7, 12)));
  const r = await page.evaluate(() => {
    const dlg = document.getElementById("noteDialog");
    const sel = ['input[type="text"]', ".secondary-btn", ".primary-btn"];
    return sel.map((s) => {
      const el = [...dlg.querySelectorAll(s)].find((e) => e.offsetParent !== null);
      return getComputedStyle(el).borderTopLeftRadius;
    });
  });
  expect(new Set(r).size).toBe(1);
  await page.keyboard.press("Escape");
  await page.click("#settingsBtn");
  const cards = await page.evaluate(() =>
    [...document.querySelectorAll("#settingsDialog .group-card")].map((c) => getComputedStyle(c).borderTopLeftRadius)
  );
  expect(new Set(cards)).toEqual(new Set(["10px"]));
  const tokens = await page.evaluate(() => {
    const cs = getComputedStyle(document.documentElement);
    return ["--radius-sm", "--radius-md", "--radius-lg"].map((t) => cs.getPropertyValue(t).trim());
  });
  expect(tokens).toEqual(["10px", "14px", "18px"]);
});
