// Font decision (owner, redesign step 5): the app uses the iOS system font,
// not SF Rounded. This file used to guard the rounded stack's ordering; it
// now guards the replacement:
//   - body and every form control resolve to the system UI stack
//     (-apple-system first, so iOS picks SF Pro / the Dynamic Type font),
//   - no "ui-rounded"/"SF Pro Rounded" is left in the CSS or the share
//     image's canvas font,
//   - controls inherit the page font instead of the UA's control font,
//   - the Dynamic Type opt-in (font: -apple-system-body) restates the family,
//   - numbers that change in place (day numbers, times, counts) are tabular.
const { test, expect } = require("@playwright/test");
const fs = require("node:fs");
const path = require("node:path");
const { appFiles } = require("./support/app-source");

test.use({ serviceWorkers: "block" });

// getComputedStyle().fontFamily keeps the author's list (Chromium spells the
// BlinkMacSystemFont keyword as "system-ui"), so compare normalised entries.
function families(fontFamily) {
  return fontFamily
    .split(",")
    .map((s) => s.trim().replace(/^["']|["']$/g, "").toLowerCase());
}

function expectSystemStack(fontFamily) {
  const list = families(fontFamily);
  expect(list[0]).toBe("-apple-system");
  expect(list[list.length - 1]).toBe("sans-serif");
  expect(list).toContain("sf pro text");
  expect(list.some((f) => /rounded/.test(f))).toBe(false);
}

test("body and form controls use the system font stack", async ({ page }) => {
  await page.goto("/index.html");
  await page.waitForSelector("#dayGrid .day-cell");
  await page.evaluate(() => document.getElementById("settingsDialog").showModal());
  const fonts = await page.evaluate(() =>
    ["body", "#todayBtn", ".brush-btn", ".day-cell", "#p1NameInput", "#settingsDoneBtn", "#exportBtn", ".dialog-btn"].map((s) => ({
      s,
      f: getComputedStyle(document.querySelector(s)).fontFamily,
    }))
  );
  const bodyFont = fonts[0].f;
  expectSystemStack(bodyFont);
  for (const { s, f } of fonts) expect(f, `${s} inherits the page font`).toBe(bodyFont);
});

test("controls inherit the font from a generic rule, not one selector at a time", () => {
  const css = fs.readFileSync(path.join(__dirname, "..", "styles.css"), "utf8");
  expect(css).toMatch(/button,\s*input,\s*textarea,\s*select\s*\{\s*font-family:\s*inherit;/);
});

test("no rounded face is left anywhere", () => {
  for (const file of ["styles.css", ...appFiles(), "index.html"]) {
    const src = fs.readFileSync(path.join(__dirname, "..", file), "utf8");
    expect(src, file).not.toMatch(/ui-rounded|SF Pro Rounded/i);
  }
});

test("the Dynamic Type opt-in restates the system family after the shorthand", () => {
  const css = fs.readFileSync(path.join(__dirname, "..", "styles.css"), "utf8");
  const block = css.match(/@supports \(font: -apple-system-body\)\s*\{\s*html\s*\{([^}]*)\}/);
  expect(block).not.toBeNull();
  const decls = block[1];
  expect(decls.indexOf("font: -apple-system-body")).toBeLessThan(decls.indexOf("font-family"));
  expect(decls).toMatch(/font-family:\s*-apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif;/);
});

test("the share image draws with the same system stack", async ({ page }) => {
  await page.goto("/index.html");
  await page.waitForSelector("#dayGrid .day-cell");
  const fonts = await page.evaluate(() => {
    const seen = new Set();
    const p = CanvasRenderingContext2D.prototype;
    const orig = p.fillText;
    p.fillText = function () {
      seen.add(this.font);
      return orig.apply(this, arguments);
    };
    drawCalendarToCanvas(document.getElementById("shareCanvas"));
    p.fillText = orig;
    return [...seen];
  });
  expect(fonts.length).toBeGreaterThan(0);
  for (const f of fonts) {
    expect(f).toMatch(/-apple-system/);
    expect(f).not.toMatch(/rounded/i);
  }
});

test("day numbers, times and counts use tabular figures", async ({ page }) => {
  await page.goto("/index.html");
  await page.evaluate(() => {
    localStorage.setItem("kk.entries", JSON.stringify({ "2026-08-12": "p1", "2026-08-13": "p2" }));
  });
  await page.reload();
  await page.waitForSelector("#dayGrid .day-cell");
  const r = await page.evaluate(() =>
    [".day-cell .num", ".stat-chip", "#handoverDate", "#readOnlyNote", ".row-value"].map(
      (s) => getComputedStyle(document.querySelector(s)).fontVariantNumeric
    )
  );
  for (const v of r) expect(v).toBe("tabular-nums");
});
