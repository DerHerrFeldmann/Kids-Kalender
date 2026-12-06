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

// Migrated in step 5: the image's weekday row now matches the app (gray
// "Mo Di …" in normal case on white, no band) instead of an uppercase band.
test("shared image: legend and app-style weekday labels", async ({ page }) => {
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
  expect(rectStyles).not.toContain("#ececf0");
  expect(rectStyles).not.toContain("#3a3a3f");
  expect(texts).not.toContain("MO");
  const wk = calls.find((c) => c.k === "text" && c.text === "Mo");
  expect(wk.style).toBe("#5b5b60");
});

function luminance(rgb) {
  const [r, g, b] = rgb.map((v) => {
    v /= 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

// Migrated with the alert/action-sheet redesign: a destructive button is
// red TEXT (iOS text buttons), so the red must read >= 4.5:1 on the card,
// in the alert and in the action-sheet variant.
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
    const rgb = (s) => s.match(/\d+/g).slice(0, 3).map(Number);
    for (const kind of ["alert", "sheet"]) {
      await page.evaluate((kind) => {
        window.__p = askConfirm({ title: "t", text: "x", accept: "Löschen", danger: true, kind });
      }, kind);
      const d = await read();
      expect(d.fg, kind).toBe(d.danger);
      const [l1, l2] = [luminance(rgb(d.bg)), luminance(rgb(d.fg))].sort((a, b) => b - a);
      expect((l1 + 0.05) / (l2 + 0.05), kind).toBeGreaterThanOrEqual(4.5);
      await page.click('#confirmDialog button[value="decline"]');
    }
    await page.evaluate(() => {
      window.__p = askConfirm({ title: "t", text: "x", accept: "OK" });
    });
    const n = await read();
    expect(n.fg).not.toBe(n.danger);
  });
}

test("note delete and restore confirmations are danger-styled", async ({ page }) => {
  await seed(page, { notes: { "2026-08-05": "Zahnarzt" } });
  await page.locator('.day-cell[data-date="2026-08-05"]').focus();
  await page.keyboard.press("Space");
  await page.click("#noteDeleteBtn");
  const color = await page.evaluate(() => getComputedStyle(document.getElementById("confirmAcceptBtn")).color);
  expect(color).toBe("rgb(215, 0, 21)");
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
// rows (no own corners; the color well is a circle). Migrated again with the
// note sheet, which is now built the same way: its field and delete row sit
// in group cards, which must use the settings sheet's radius token.
test("inputs and buttons in one dialog share the same corner radius", async ({ page }) => {
  await open(page);
  await page.evaluate(() => {
    state.notes["2026-08-12"] = "x";
    openNoteDialog(new Date(2026, 7, 12));
  });
  const r = await page.evaluate(() =>
    [...document.querySelectorAll("#noteDialog .group-card")].map((c) => getComputedStyle(c).borderTopLeftRadius)
  );
  expect(r.length).toBe(2);
  expect(new Set(r).size).toBe(1);
  expect(r[0]).toBe("10px");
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
