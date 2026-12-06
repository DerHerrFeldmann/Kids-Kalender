// Repro for review finding: "No pressed or focus state anywhere, and
// `--chip-bg` means 'on' and 'off' simultaneously" (styles.css:~28 and
// surrounding rules for .icon-btn / .icon-btn.active / .brush-btn).
//
// Root cause #1 (no pressed feedback): `* { -webkit-tap-highlight-color:
// transparent; }` (styles.css line ~47) kills the mobile tap flash, and
// nothing puts anything back - there is no `:active` rule anywhere in
// styles.css for `.icon-btn` or `.brush-btn`. So a real, held-down press on
// settings/share/undo/a month arrow changes neither background-color nor
// transform: the button looks 100% identical pressed and unpressed.
//
// Root cause #2 (one token, two opposite meanings): `.icon-btn.active`
// (styles.css ~109) uses `background: var(--chip-bg)` to mean "toggled ON"
// (e.g. the paint-mode button once armed). Meanwhile an *inactive*
// `.brush-btn` (styles.css ~303-311) also resolves to `background:
// var(--chip-bg)` by default - app.js's updateBrushActiveStyles() only sets
// an inline background on the *selected* brush (via `${color}33`) and
// clears the inline style (falls back to the CSS var(--chip-bg) default)
// on the *unselected* one. So the exact same computed background-color
// reads as "armed/on" in the icon bar and "not selected/off" in the brush
// bar, right next to each other on screen.
//
// This test FAILS on the current, unfixed styles.css:
//  - a real mouse-down-and-hold on #shareBtn produces zero change in
//    background-color or transform, even though the browser does apply
//    `:active` (confirmed via `el.matches(':active')`);
//  - the resolved background-color of an *active* `.icon-btn` (paint mode,
//    armed) is bitwise identical to the resolved background-color of an
//    *inactive*, unselected `.brush-btn`.
// It should PASS once a `:active` rule gives buttons real pressed feedback
// (e.g. `background: var(--chip-bg); transform: scale(0.96);`) and the
// inactive brush stops resorting to the same `--chip-bg` token that
// `.icon-btn.active` uses for "on" (e.g. inactive brush becomes
// outlined/transparent instead).
const { test } = require("@playwright/test");
const assert = require("node:assert/strict");

test.use({ serviceWorkers: "block" });

test("pressing an icon button gives visible feedback, and active/inactive states don't share one ambiguous background", async ({ page }) => {
  await page.goto("/index.html");
  await page.waitForSelector("#dayGrid .day-cell");

  // --- Part 1: pressing a button should visibly change it -----------------
  const shareBtn = page.locator("#shareBtn");
  const box = await shareBtn.boundingBox();
  assert.ok(box, "#shareBtn must be visible/laid out to test its pressed state");
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;

  const readVisualState = () =>
    shareBtn.evaluate((el) => {
      const cs = window.getComputedStyle(el);
      return { bg: cs.backgroundColor, transform: cs.transform };
    });

  const beforePress = await readVisualState();

  await page.mouse.move(cx, cy);
  await page.mouse.down();
  const duringPress = await shareBtn.evaluate((el) => {
    const cs = window.getComputedStyle(el);
    return {
      bg: cs.backgroundColor,
      transform: cs.transform,
      isActive: el.matches(":active"),
    };
  });
  await page.mouse.up();

  // The mousedown+mouseup above is a real click, which now opens #shareDialog
  // (choice between sharing as image vs. as a link) - close it via Escape
  // (leaves dialog.returnValue as "", so no share action fires) before part 2
  // interacts with the rest of the page.
  await page.keyboard.press("Escape");

  assert.ok(
    duringPress.isActive,
    "sanity check failed: a real, held mouse-down on #shareBtn should put it in the :active state " +
      "(otherwise this test isn't exercising the pressed state at all)"
  );

  const changed = duringPress.bg !== beforePress.bg || duringPress.transform !== beforePress.transform;
  assert.ok(
    changed,
    `BUG: pressing #shareBtn produces zero visual feedback - background-color stayed ` +
      `"${beforePress.bg}" and transform stayed "${beforePress.transform}" both before and during a real ` +
      "mouse-down, because there is no :active rule for .icon-btn (only the tap-highlight was removed, " +
      "nothing was put back)."
  );

  // --- Part 2: "on" and "off" must not look alike -------------------------
  // Migrated with the iOS chrome: the select toggle is now a text button
  // ("Auswählen" -> bold "Fertig") and the person picker a segmented
  // control whose --chip-bg track sits behind *both* segments, with a thumb
  // marking the selected one. So the original "armed icon background vs.
  // inactive brush background" comparison no longer applies; the intent is
  // kept: the armed toggle differs visibly from the unarmed one, never uses
  // the --chip-bg track colour, and the selected segment differs from the
  // unselected one.
  const paintModeBtn = page.locator("#paintModeBtn");
  await expect_(paintModeBtn, "aria-pressed", "false");
  const readToggle = () =>
    paintModeBtn.evaluate((el) => {
      const cs = window.getComputedStyle(el);
      return { text: el.textContent, weight: cs.fontWeight, bg: cs.backgroundColor };
    });
  const unarmed = await readToggle();
  await paintModeBtn.click();
  await expect_(paintModeBtn, "aria-pressed", "true");
  await expect_class(paintModeBtn, "active");
  const armed = await readToggle();
  console.log("select toggle unarmed/armed:", unarmed, armed);
  assert.notDeepEqual(
    { text: armed.text, weight: armed.weight },
    { text: unarmed.text, weight: unarmed.weight },
    "BUG: the armed select toggle looks exactly like the unarmed one"
  );

  const chipBg = await page.evaluate(() => {
    const i = document.createElement("i");
    i.style.background = "var(--chip-bg)";
    document.body.appendChild(i);
    const c = window.getComputedStyle(i).backgroundColor;
    i.remove();
    return c;
  });
  assert.notEqual(armed.bg, chipBg, "BUG: the armed toggle reuses --chip-bg, the segmented control's neutral track");

  const thumbLeft = await page.evaluate(() => {
    const g = document.querySelector(".brush-group");
    const thumb = window.getComputedStyle(g, "::before");
    const gb = g.getBoundingClientRect();
    const m = new DOMMatrix(thumb.transform === "none" ? undefined : thumb.transform);
    return gb.left + parseFloat(thumb.left) + m.m41;
  });
  const p1Box = await page.locator("#p1Brush").boundingBox();
  const p2Box = await page.locator("#p2Brush").boundingBox();
  // The thumb (the only "selected" background) sits behind p1, not p2.
  assert.ok(
    Math.abs(thumbLeft - p1Box.x) < 4 && Math.abs(thumbLeft - p2Box.x) > 20,
    `BUG: the segmented thumb (left=${thumbLeft}) is not behind the selected #p1Brush (x=${p1Box.x})`
  );
});

async function expect_(locator, attr, value) {
  const actual = await locator.getAttribute(attr);
  assert.equal(actual, value, `expected ${attr}="${value}" but got ${attr}="${actual}"`);
}

async function expect_class(locator, className) {
  const classAttr = (await locator.getAttribute("class")) || "";
  assert.ok(
    classAttr.split(/\s+/).includes(className),
    `expected element to have class "${className}", got class="${classAttr}"`
  );
}
