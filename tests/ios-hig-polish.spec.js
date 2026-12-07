const { test, expect } = require("@playwright/test");
const fs = require("fs");
const zlib = require("zlib");
const path = require("path");
const { readAppSource } = require("./support/app-source");

test.use({ serviceWorkers: "block" });
test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-08-12T12:00:00"));
  await page.goto("/index.html");
  await page.waitForSelector("#dayGrid .day-cell");
});

// Minimal PNG decoder (8-bit RGBA, non-interlaced): returns the min alpha.
function minAlpha(file) {
  const buf = fs.readFileSync(path.join(__dirname, "..", "icons", file));
  let off = 8, w, h, colorType;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString("ascii", off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") { w = data.readUInt32BE(0); h = data.readUInt32BE(4); colorType = data[9]; }
    if (type === "IDAT") idat.push(data);
    off += 12 + len;
  }
  if (colorType !== 6) return 255; // no alpha channel at all
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const bpp = 4, stride = w * bpp;
  let prev = Buffer.alloc(stride), min = 255;
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const row = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? row[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
      let p = 0;
      if (f === 1) p = a;
      else if (f === 2) p = b;
      else if (f === 3) p = (a + b) >> 1;
      else if (f === 4) {
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      row[i] = (row[i] + p) & 255;
    }
    for (let x = 3; x < stride; x += 4) min = Math.min(min, row[x]);
    prev = row;
  }
  return min;
}

for (const f of ["icon-180.png", "icon-192.png", "icon-512.png", "icon-1024.png", "icon-maskable-512.png"]) {
  test(`${f} is fully opaque (iOS fills transparency black)`, () => {
    expect(minAlpha(f)).toBe(255);
  });
}

test("manifest: 'any' icons plus a separate maskable one, all precached for offline", async ({ request }) => {
  const manifest = await (await request.get("/manifest.json")).json();
  expect(manifest.icons).toEqual([
    { src: "icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
    { src: "icons/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
  ]);
  const sw = await (await request.get("/sw.js")).text();
  for (const { src } of manifest.icons) expect(sw).toContain(`"./${src}"`);
  expect(sw).toContain('"./icons/icon-180.png"');
  // The App Store size is never fetched by the PWA: not worth precaching.
  expect(sw).not.toContain("icon-1024.png");
});

test("controls meet the 44px touch target", async ({ page }) => {
  await page.locator("#settingsBtn").click();
  const heights = await page.evaluate(() => {
    const h = (el) => el.getBoundingClientRect().height;
    const mk = (cls) => {
      const b = document.createElement("button");
      b.className = cls;
      b.textContent = "x";
      document.body.append(b);
      return h(b);
    };
    return {
      brush: h(document.querySelector(".brush-btn")),
      color: h(document.querySelector('.settings-form input[type="color"]')),
      primary: mk("primary-btn"),
      // Dialog redesign: alert/action-sheet buttons and nav-bar buttons
      // replaced .secondary-btn/.text-btn.
      dialog: mk("dialog-btn"),
      nav: mk("nav-btn"),
    };
  });
  for (const [k, v] of Object.entries(heights)) expect(v, k).toBeGreaterThanOrEqual(44);
});

// Once per bottom-anchored surface: the toolbar and the action sheet (which
// replaces it on screen while open), never twice on the same one.
test("bottom safe-area inset is applied exactly once", async ({ page }) => {
  const hits = await page.evaluate(() => {
    const out = [];
    for (const sheet of document.styleSheets)
      for (const r of sheet.cssRules)
        if (r.style && /safe-area-inset-bottom/.test(r.cssText)) out.push(r.selectorText);
    return out;
  });
  expect(hits.sort()).toEqual([".action-sheet", ".brush-bar"]);
});

test("buttons give pressed feedback", async ({ page }) => {
  const sels = [".primary-btn", ".dialog-btn", ".nav-btn", ".today-btn", ".notes-hint-dismiss"];
  for (const s of sels) {
    await page.evaluate((s) => {
      const b = document.createElement("button");
      b.id = "probe";
      b.className = s.slice(1);
      b.textContent = "probe";
      b.style.cssText = "position:fixed;top:100px;left:20px;z-index:99999";
      document.body.append(b);
    }, s);
    const style = () =>
      page.$eval("#probe", (e) => {
        const c = getComputedStyle(e);
        return [c.opacity, c.filter, c.transform, c.backgroundColor].join("|");
      });
    const rest = await style();
    await page.locator("#probe").hover();
    await page.mouse.down();
    expect(await style(), s).not.toBe(rest);
    await page.mouse.up();
    await page.evaluate(() => document.getElementById("probe").remove());
  }
});

test("touchstart no-op listener makes iOS apply :active", async ({ page }) => {
  const src = readAppSource();
  expect(src).toMatch(/document\.addEventListener\("touchstart",\s*\(\)\s*=>\s*\{\},\s*\{\s*passive:\s*true\s*\}\)/);
});

test("text size is not inflated by iOS landscape auto-adjust", async ({ page }) => {
  const v = await page.evaluate(() => {
    const c = getComputedStyle(document.documentElement);
    return c.getPropertyValue("-webkit-text-size-adjust") || c.getPropertyValue("text-size-adjust");
  });
  expect(v).toBe("100%");
});

test("type tokens are rem-based on a 17px root so Dynamic Type scales them", async ({ page }) => {
  const r = await page.evaluate(() => {
    const root = document.documentElement;
    const probe = document.createElement("div");
    probe.style.fontSize = "var(--font-md)";
    document.body.append(probe);
    const at = (px) => {
      root.style.fontSize = px + "px";
      return parseFloat(getComputedStyle(probe).fontSize);
    };
    return { base: at(17), big: at(34) };
  });
  expect(r.base).toBeCloseTo(16, 1);
  expect(r.big).toBeCloseTo(32, 1); // scales with the root size
});

test("html opts into the iOS body text style where supported", () => {
  const css = fs.readFileSync(path.join(__dirname, "..", "styles.css"), "utf8");
  expect(css).toMatch(/@supports \(font: -apple-system-body\)\s*\{\s*html\s*\{\s*font: -apple-system-body;/);
});

test("every SVG glyph is decorative (aria-hidden); the buttons carry the names", async ({ page }) => {
  await page.locator("#settingsBtn").click();
  const missing = await page.evaluate(() =>
    [...document.querySelectorAll("svg")]
      .filter((s) => s.getAttribute("aria-hidden") !== "true")
      .map((s) => s.closest("[id]")?.id ?? s.outerHTML.slice(0, 60))
  );
  expect(missing).toEqual([]);
});

for (const scheme of ["light", "dark"]) {
  test(`row chevron: 20px, stroke 2.5, --chevron gray with >= 3:1 on the card (${scheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.locator("#settingsBtn").click();
    const chevron = page.locator("#languageBtn .row-chevron");
    const box = await chevron.boundingBox();
    expect([box.width, box.height]).toEqual([20, 20]);
    const { stroke, color, card } = await chevron.evaluate((el) => ({
      stroke: getComputedStyle(el).strokeWidth,
      color: getComputedStyle(el).color,
      card: getComputedStyle(el.closest(".group-card")).backgroundColor,
    }));
    expect(stroke).toBe("2.5px");
    expect(color).toBe(scheme === "light" ? "rgb(142, 142, 147)" : "rgb(110, 110, 115)");
    const lum = (rgb) => {
      const c = rgb.match(/\d+/g).slice(0, 3).map((v) => {
        const x = v / 255;
        return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    };
    const [hi, lo] = [lum(color), lum(card)].sort((a, b) => b - a);
    expect((hi + 0.05) / (lo + 0.05)).toBeGreaterThanOrEqual(3);
  });
}

test("the tip's close button is a plain 15px xmark", async ({ page }) => {
  const box = await page.evaluate(() => {
    document.getElementById("notesHint").hidden = false;
    const svg = document.querySelector("#notesHintDismiss svg");
    const r = svg.getBoundingClientRect();
    return [r.width, r.height];
  });
  expect(box).toEqual([15, 15]);
});

test("today's marker is a circle, and every day number has the same square box", async ({ page }) => {
  const boxes = await page.evaluate(() =>
    [...document.querySelectorAll("#dayGrid .day-cell .num")].map((n) => {
      const r = n.getBoundingClientRect();
      return `${r.width}x${r.height}`;
    })
  );
  expect(new Set(boxes)).toEqual(new Set(["24x24"]));
  const radius = await page.locator(".day-cell.today .num").evaluate((n) => getComputedStyle(n).borderRadius);
  expect(parseFloat(radius)).toBeGreaterThanOrEqual(12);
});
