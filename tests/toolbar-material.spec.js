const { test, expect } = require("@playwright/test");
const { afterFrames } = require("./support/page-probes");
const zlib = require("zlib");

// The bottom toolbar must be a (mostly) opaque material: calendar content
// scrolling underneath may tint it, but must never show through crisply.

function decodePng(buf) {
  let off = 8, w, h, ct;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString("ascii", off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") { w = data.readUInt32BE(0); h = data.readUInt32BE(4); ct = data[9]; }
    if (type === "IDAT") idat.push(data);
    off += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const bpp = ct === 6 ? 4 : 3, stride = w * bpp;
  const out = Buffer.alloc(h * stride);
  let prev = Buffer.alloc(stride);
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
    row.copy(out, y * stride);
    prev = row;
  }
  return { w, h, bpp, data: out };
}

// Largest per-channel spread within a clip of the page.
async function spread(page, clip) {
  const { w, h, bpp, data } = decodePng(await page.screenshot({ clip }));
  let lo = 255, hi = 0;
  for (let i = 0; i < w * h * bpp; i += bpp) {
    for (let c = 0; c < 3; c++) { lo = Math.min(lo, data[i + c]); hi = Math.max(hi, data[i + c]); }
  }
  return hi - lo;
}

const cases = [
  { name: "landscape touch phone", viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true },
  { name: "portrait 320x568", viewport: { width: 320, height: 568 }, hasTouch: true, isMobile: true },
];

for (const scheme of ["light", "dark"]) {
  for (const c of cases) {
    test.describe(`${c.name}, ${scheme}`, () => {
      test.use({ serviceWorkers: "block", viewport: c.viewport, hasTouch: c.hasTouch, isMobile: c.isMobile, colorScheme: scheme });

      test("content scrolled under the toolbar does not show through its empty areas", async ({ page }) => {
        await page.clock.setFixedTime(new Date("2026-08-12T12:00:00"));
        await page.goto("/index.html");
        await page.waitForSelector("#dayGrid .day-cell");
        // Force the strongest possible content: full-contrast day numbers.
        await page.addStyleTag({ content: ".day-cell, .day-cell * { color: " + (scheme === "dark" ? "#fff" : "#000") + " !important; }" });
        const bar = page.locator("footer.brush-bar");
        // Scroll in steps so some row of day cells sits under the toolbar.
        const worst = { v: 0 };
        for (const frac of [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9]) {
          await page.evaluate((f) => window.scrollTo({ top: (document.documentElement.scrollHeight - innerHeight) * f, behavior: "instant" }), frac);
          // Measure once the scrolled position has been painted.
          await afterFrames(page, 2);
          const b = await bar.boundingBox();
          const today = await page.locator("#todayBtn").boundingBox();
          const seg = await page.locator(".brush-group").boundingBox();
          const undo = await page.locator("#undoBtn").boundingBox();
          const top = b.y + 2, h = Math.min(today.y, seg.y) - b.y - 4; // padding strip above the controls
          const clips = [{ x: b.x, y: top, width: b.width, height: h }];
          const gx = (l, r) => ({ x: l + 2, y: seg.y + 4, width: Math.max(r - l - 4, 1), height: seg.height - 8 });
          if (seg.x - (today.x + today.width) > 8) clips.push(gx(today.x + today.width, seg.x));
          if (undo.x - (seg.x + seg.width) > 8) clips.push(gx(seg.x + seg.width, undo.x));
          for (const clip of clips) worst.v = Math.max(worst.v, await spread(page, clip));
        }
        // A ~94% opaque bar leaves < 16/255 even over pure black/white glyphs.
        expect(worst.v).toBeLessThan(16);
      });
    });
  }
}
