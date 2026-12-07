// Platform-layer fixes from the mobile-native audit:
// - text fields never below 16px (iOS zooms the page into a smaller field and
//   stays zoomed), whatever the Dynamic Type size makes 1rem;
// - the page behind a modal dialog does not scroll;
// - content text (a note being read, the privacy sheet, an alert's message)
//   can be selected and copied, while controls and the calendar chrome stay
//   unselectable (a long press on a day opens its note);
// - "Reduce transparency" makes the toolbar and the dialog backdrop opaque.
// What needs a phone: the actual zoom, rubber-banding and the long-press
// callout are iOS behaviours that Chromium emulation does not reproduce.
const fs = require("node:fs");
const path = require("node:path");
const { test, expect } = require("@playwright/test");
const { afterFrames } = require("./support/page-probes");
const { closeDialogAndSettle } = require("./support/dialogs");

test.use({ serviceWorkers: "block" });

async function open(page, { notes = {}, viewport = { width: 390, height: 844 } } = {}) {
  await page.setViewportSize(viewport);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addInitScript((notes) => {
    if (sessionStorage.getItem("seeded")) return;
    sessionStorage.setItem("seeded", "1");
    localStorage.setItem("kk.notes", JSON.stringify(notes));
  }, notes);
  await page.goto("/index.html", { waitUntil: "load" });
  await page.waitForFunction(() => document.getElementById("dayGrid").children.length > 0);
}

// Text-entry controls: the ones iOS zooms into on focus.
const TEXT_ENTRY =
  'input:not([type="color"], [type="checkbox"], [type="radio"], [type="file"], [type="range"], [type="hidden"]), textarea, select';

for (const rootSize of [13, 14, 15, 17, 23]) {
  test(`every text field is at least 16px at a ${rootSize}px root size (no iOS zoom on focus)`, async ({ page }) => {
    await open(page);
    // Stands in for -apple-system-body at a smaller/larger Dynamic Type setting.
    await page.evaluate((size) => document.documentElement.style.setProperty("font-size", `${size}px`), rootSize);
    const sizes = await page.evaluate(
      (selector) => [...document.querySelectorAll(selector)].map((el) => [el.id, parseFloat(getComputedStyle(el).fontSize)]),
      TEXT_ENTRY
    );
    expect(sizes.map(([id]) => id)).toEqual(expect.arrayContaining(["p1NameInput", "p2NameInput", "noteInput"]));
    for (const [id, size] of sizes) expect(size, id).toBeGreaterThanOrEqual(16);
  });
}

test.describe("scroll lock behind dialogs", () => {
  // Short enough that the month scrolls (as in landscape on a phone).
  const viewport = { width: 390, height: 500 };

  const scrollTop = (page) => page.evaluate(() => document.scrollingElement.scrollTop);

  test("the page cannot be scrolled while a dialog is open, and can again after it closes", async ({ page }) => {
    await open(page, { viewport });
    expect(await page.evaluate(() => document.scrollingElement.scrollHeight > innerHeight)).toBe(true);

    await page.click("#shareBtn");
    await page.waitForSelector("#shareDialog[open]");
    // Over the backdrop, above the action sheet.
    await page.mouse.move(195, 40);
    await page.mouse.wheel(0, 400);
    await page.keyboard.press("PageDown");
    await page.keyboard.press("End");
    // Give a (wrongly) scrolling page time to move: smooth scrolling runs
    // over frames, ~20 of them cover its animation.
    await afterFrames(page, 20);
    expect(await scrollTop(page)).toBe(0);

    await page.keyboard.press("Escape");
    await page.waitForSelector("#shareDialog:not([open])", { state: "attached" });
    await page.mouse.move(195, 200);
    await page.mouse.wheel(0, 400);
    await expect.poll(() => scrollTop(page)).toBeGreaterThan(0);
  });

  test("the scroll position is kept while the dialog is open", async ({ page }) => {
    await open(page, { viewport });
    await page.mouse.move(195, 200);
    await page.mouse.wheel(0, 60);
    await expect.poll(() => scrollTop(page)).toBeGreaterThan(0);
    const before = await scrollTop(page);
    // Not page.click(): that scrolls the (top) button into view first.
    await page.evaluate(() => document.getElementById("settingsBtn").click());
    await page.waitForSelector("#settingsDialog[open]");
    expect(await scrollTop(page)).toBe(before);
    // The scroll lock is released in the dialog's close handler.
    await closeDialogAndSettle(page, "#settingsDialog", () => page.keyboard.press("Escape"));
    expect(await scrollTop(page)).toBe(before);
  });

  test("scrollable dialogs keep their own scrolling and do not chain it to the page", async ({ page }) => {
    await open(page);
    const behaviour = await page.evaluate(() =>
      [".alert", ".action-sheet", ".sheet-body"].map((selector) => [
        selector,
        getComputedStyle(document.querySelector(selector)).overscrollBehaviorY,
      ])
    );
    expect(behaviour).toEqual([
      [".alert", "contain"],
      [".action-sheet", "contain"],
      [".sheet-body", "contain"],
    ]);
  });
});

test.describe("text selection", () => {
  const userSelect = (page, selector) => page.locator(selector).first().evaluate((el) => getComputedStyle(el).userSelect);

  test("content text is selectable: the note being read, the privacy sheet, an alert's message", async ({ page }) => {
    await open(page);
    expect(await userSelect(page, "#noteReadText")).toBe("text");
    expect(await userSelect(page, "#privacyDialog .sheet-body")).toBe("text");
    expect(await userSelect(page, "#infoDialogText")).toBe("text");
    expect(await userSelect(page, "#confirmDialogText")).toBe("text");
    // The link to copy by hand is still selected as a whole.
    expect(await userSelect(page, "#infoDialogDetail")).toBe("all");

    // And it really selects: a triple click on a privacy line.
    await page.click("#settingsBtn");
    await page.click("#privacyBtn");
    await page.waitForSelector("#privacyDialog[open]");
    await page.locator("#privacyDialog .info-row").nth(1).click({ clickCount: 3 });
    expect((await page.evaluate(() => getSelection().toString())).trim().length).toBeGreaterThan(5);
  });

  test("controls and the calendar stay unselectable, without the long-press callout on days", async ({ page }) => {
    await open(page);
    for (const selector of [".day-cell", "#monthTitle", ".brush-bar", "#settingsBtn", ".dialog-btn", ".sheet-nav h2", "#confirmDialogTitle", "#shareDialogText"]) {
      expect(await userSelect(page, selector), selector).toBe("none");
    }
    const day = page.locator(".day-cell:not(.outside)").nth(3);
    await day.dblclick();
    expect(await page.evaluate(() => getSelection().toString())).toBe("");

    // Chromium drops -webkit-touch-callout from the CSSOM; check the rule itself.
    const css = fs.readFileSync(path.join(__dirname, "..", "styles.css"), "utf8");
    const rule = /([^{}]*)\{[^}]*-webkit-touch-callout:\s*none[^}]*\}/g;
    const selectors = [...css.matchAll(rule)].map((m) => m[1]).join(",");
    expect(selectors).toMatch(/\.app\b/);
  });

  test("the note field and name fields stay editable text", async ({ page }) => {
    await open(page);
    for (const selector of ["#noteInput", "#p1NameInput"]) expect(await userSelect(page, selector), selector).toBe("text");
  });
});

test.describe("Reduce transparency", () => {
  async function reduceTransparency(page) {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-transparency", value: "reduce" }] });
  }

  const alpha = (color) => {
    const m = /rgba?\(([^)]+)\)/.exec(color) ?? /color\(srgb ([^)]+)\)/.exec(color);
    const parts = m[1].split(/[\s,/]+/).filter(Boolean);
    return parts.length === 4 ? Number(parts[3]) : 1;
  };

  test("the toolbar and the dialog backdrop are opaque, without blur", async ({ page }) => {
    await open(page);
    await reduceTransparency(page);
    expect(await page.evaluate(() => matchMedia("(prefers-reduced-transparency: reduce)").matches)).toBe(true);
    const bar = await page.locator(".brush-bar").evaluate((el) => {
      const s = getComputedStyle(el);
      return { background: s.backgroundColor, filter: s.backdropFilter };
    });
    expect(alpha(bar.background)).toBe(1);
    expect(bar.filter).toBe("none");

    await page.click("#settingsBtn");
    await page.waitForSelector("#settingsDialog[open]");
    const backdrop = await page.evaluate(() => getComputedStyle(document.querySelector("#settingsDialog"), "::backdrop").backgroundColor);
    expect(alpha(backdrop)).toBe(1);
  });

  test("without the setting both stay translucent", async ({ page }) => {
    await open(page);
    const background = await page.locator(".brush-bar").evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(alpha(background)).toBeLessThan(1);
  });
});
