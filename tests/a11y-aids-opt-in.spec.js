// "Barrierefreiheit-Hilfen": an opt-in, device-local setting that brings back
// the non-color owner cues (WCAG 1.4.1) the grid shows by default only as
// fill color — owner initials in day cells and in the share image (a shared
// day shows both), stronger cell borders and secondary text. Default
// OFF (see ownership-conveyed-by-hue-alone.spec.js). Stored under its own
// localStorage key, never in state.settings, so sync, backup and restore
// neither carry nor overwrite it. Also covers the automatic OS preferences
// (prefers-contrast: more, prefers-reduced-motion: reduce).
const { test, expect } = require("@playwright/test");

const { API_BASE: API } = require("./support/env");

test.use({ serviceWorkers: "block" });
test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-08-12T12:00:00"));
});

const KEYS = { p1: "2026-08-03", p2: "2026-08-17", both: "2026-08-20" };

async function seed(page, { aids = false, settings = { p1Name: "Moritz", p2Name: "Wiebke" } } = {}) {
  await page.goto("/index.html");
  await page.evaluate(
    ([keys, s, on]) => {
      localStorage.setItem("kk.entries", JSON.stringify({ [keys.p1]: "p1", [keys.p2]: "p2", [keys.both]: "both" }));
      localStorage.setItem("kk.notes", JSON.stringify({ [keys.p1]: "x", [keys.p2]: "x", [keys.both]: "x" }));
      localStorage.setItem("kk.settings", JSON.stringify(s));
      if (on) localStorage.setItem("kk.a11yAids", "1");
    },
    [KEYS, settings, aids]
  );
  await page.reload();
  await page.waitForSelector("#dayGrid .day-cell");
}

const aidsSwitch = (page) => page.getByRole("switch", { name: "Barrierefreiheit-Hilfen" });

// Runs drawCalendarToCanvas() and records the fillText calls.
function drawTexts(page) {
  return page.evaluate(() => {
    const p = CanvasRenderingContext2D.prototype;
    const orig = p.fillText;
    const calls = [];
    p.fillText = function (text, x, y) {
      calls.push({ text, x, y });
      return orig.apply(this, arguments);
    };
    drawCalendarToCanvas(document.getElementById("shareCanvas"));
    p.fillText = orig;
    return calls;
  });
}

test("default OFF: switch unchecked, no initials in cells", async ({ page }) => {
  await seed(page);
  await expect(page.locator("body")).not.toHaveClass(/a11y-aids/);
  await expect(page.locator(".owner-mark")).toHaveCount(0);
  await page.click("#settingsBtn");
  await expect(aidsSwitch(page)).not.toBeChecked();
});

test("the switch is labelled, described, keyboard operable and a 44px target", async ({ page }) => {
  await seed(page);
  await page.click("#settingsBtn");
  const sw = aidsSwitch(page);
  await expect(sw).toHaveAccessibleDescription(/.+/);
  const row = await page.locator("label", { has: sw }).boundingBox();
  expect(row.height).toBeGreaterThanOrEqual(44);
  await sw.focus();
  await page.keyboard.press("Space");
  await expect(sw).toBeChecked();
  await expect(page.locator("body")).toHaveClass(/\ba11y-aids\b/);
  await page.keyboard.press("Space");
  await expect(sw).not.toBeChecked();
  await expect(page.locator("body")).not.toHaveClass(/a11y-aids/);
});

test("ON at 320px with long names: initials for p1/p2/both, clear of the note dot", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await seed(page);
  await page.click("#settingsBtn");
  await page.locator("label", { has: aidsSwitch(page) }).click();
  await page.keyboard.press("Escape");

  const expected = { p1: "M", p2: "W", both: "MW" };
  for (const owner of ["p1", "p2", "both"]) {
    const cell = page.locator(`.day-cell[data-date="${KEYS[owner]}"]`);
    const mark = cell.locator(".owner-mark");
    await expect(mark).toHaveText(expected[owner]);
    await expect(mark).toHaveAttribute("aria-hidden", "true");
    const m = await mark.boundingBox();
    const d = await cell.locator(".note-dot").boundingBox();
    const c = await cell.boundingBox();
    const overlap = m.x < d.x + d.width && d.x < m.x + m.width && m.y < d.y + d.height && d.y < m.y + m.height;
    expect(overlap, `${owner}: initials overlap the note dot`).toBe(false);
    expect(m.x + m.width).toBeLessThanOrEqual(c.x + c.width);
    if (owner === "both") {
      // The dot still sits in the base triangle (below the TL-BR diagonal).
      expect((d.y - c.y) / c.height).toBeGreaterThan((d.x + d.width - c.x) / c.width);
      // Migrated (item G): the drawn 2px diagonal rendered heavy and cut
      // through the day number on the phone; it is gone. The two initials
      // are the non-color cue for a shared day.
      expect(await cell.evaluate((e) => getComputedStyle(e, "::before").content)).toBe("none");
    }
  }
  // Stronger separation between cells.
  const border = await page.locator(`.day-cell[data-date="${KEYS.p1}"]`).evaluate((e) => getComputedStyle(e).borderTopColor);
  expect(border).toBe("rgba(0, 0, 0, 0.45)");
});

test("ON persists across reload, OFF removes the initials again", async ({ page }) => {
  await seed(page);
  await page.click("#settingsBtn");
  await page.locator("label", { has: aidsSwitch(page) }).click();
  await page.reload();
  await page.waitForSelector("#dayGrid .day-cell");
  await expect(page.locator(`.day-cell[data-date="${KEYS.p1}"] .owner-mark`)).toHaveText("M");
  await page.click("#settingsBtn");
  await expect(aidsSwitch(page)).toBeChecked();
  await page.locator("label", { has: aidsSwitch(page) }).click();
  await expect(page.locator(".owner-mark")).toHaveCount(0);
  await page.reload();
  await page.waitForSelector("#dayGrid .day-cell");
  await expect(page.locator(".owner-mark")).toHaveCount(0);
});

test("device-local: not in settings, sync snapshot or backup, survives a remote replace", async ({ page }) => {
  await seed(page, { aids: true });
  const leaked = await page.evaluate(() => ({
    snapshot: JSON.stringify(syncSnapshot()),
    settingsKeys: Object.keys(syncSnapshot().settings).sort(),
    stored: localStorage.getItem("kk.settings"),
    state: JSON.stringify(state.settings),
  }));
  expect(leaked.snapshot).not.toMatch(/a11y/i);
  expect(leaked.settingsKeys).toEqual(["p1Color", "p1Name", "p2Color", "p2Name"]);
  expect(leaked.stored).not.toMatch(/a11y/i);
  expect(leaked.state).not.toMatch(/a11y/i); // exportBackup() writes state.settings

  // A remote replace (another parent's data) leaves this device's choice alone.
  await page.evaluate(() =>
    syncApply(
      [
        { key: "settings", value: { p1Name: "Xaver", p2Name: "Yvonne", p1Color: "#112233", p2Color: "#ddeeff" } },
        { key: "d:2026-08-04", value: { o: "p1" } },
      ],
      { replace: true, force: true }
    )
  );
  await expect(page.locator("body")).toHaveClass(/\ba11y-aids\b/);
  await expect(page.locator('.day-cell[data-date="2026-08-04"] .owner-mark')).toHaveText("X");
});

test("share image draws owner initials only when ON", async ({ page }) => {
  await seed(page, { settings: { p1Name: "Anna", p2Name: "Ben" } });
  let texts = (await drawTexts(page)).map((c) => c.text);
  expect(texts).not.toContain("A");
  expect(texts).not.toContain("AB");

  await page.click("#settingsBtn");
  await page.locator("label", { has: aidsSwitch(page) }).click();
  const calls = await drawTexts(page);
  texts = calls.map((c) => c.text);
  expect(texts).toContain("B");
  expect(texts).toContain("AB");
  const num = calls.find((c) => c.text === "3");
  const mark = calls.find((c) => c.text === "A");
  expect(mark.x).toBe(num.x);
});

test("prefers-contrast: more strengthens cell borders and secondary text without the toggle", async ({ page }) => {
  await seed(page);
  const read = () =>
    page.evaluate(() => ({
      // Width alone can't be compared: Chromium rounds the 0.5px hairline up to 1px at DPR 1.
      border: getComputedStyle(document.querySelector(".day-cell")).borderTopColor,
      muted: getComputedStyle(document.querySelector(".settings-hint")).color,
    }));
  const normal = await read();
  expect(normal.border).toBe("rgba(0, 0, 0, 0.1)");
  await page.emulateMedia({ contrast: "more" });
  const more = await read();
  expect(more.border).toBe("rgba(0, 0, 0, 0.45)");
  expect(more.muted).not.toBe(normal.muted);
  await expect(page.locator("body")).not.toHaveClass(/a11y-aids/);
  await expect(page.locator(".owner-mark")).toHaveCount(0);
});

test("prefers-reduced-motion: reduce switches months without the slide animation", async ({ page }) => {
  await seed(page);
  const tap = () =>
    page.evaluate(() => {
      const before = document.getElementById("monthTitle").textContent;
      document.getElementById("nextMonth").click();
      return {
        sliding: document.getElementById("calendarViewport").classList.contains("sliding"),
        changed: document.getElementById("monthTitle").textContent !== before,
      };
    });
  expect(await tap()).toEqual({ sliding: true, changed: false });
  await page.waitForFunction(() => !document.getElementById("calendarViewport").classList.contains("sliding"));
  await page.emulateMedia({ reducedMotion: "reduce" });
  expect(await tap()).toEqual({ sliding: false, changed: true });
  await expect(page.locator(".calendar-card--peek")).toHaveCount(0);
});

test("online calendar: a joining device does not inherit the setting, a kids device can still turn it on", async ({ browser }) => {
  const newDevice = async (url) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: "block" });
    await context.addInitScript((api) => {
      window.KK_API_BASE = api;
      navigator.share = async (data) => {
        window.__shared = data;
      };
    }, API);
    const page = await context.newPage();
    page.on("dialog", (dialog) => dialog.dismiss());
    await page.goto(url);
    await page.waitForFunction(() => document.getElementById("dayGrid").children.length > 0);
    return { context, page };
  };
  const parent = await newDevice("/");
  await parent.page.click("#settingsBtn");
  await parent.page.locator("label", { has: aidsSwitch(parent.page) }).click();
  await parent.page.click("#syncCreateBtn");
  await expect(parent.page.locator("#syncParentActions")).toBeVisible();
  await parent.page.click("#shareKidsLinkBtn");
  await parent.page.waitForFunction(() => window.__shared);
  const kidsLink = await parent.page.evaluate(() => window.__shared.url);

  const kid = await newDevice(kidsLink);
  await expect.poll(() => kid.page.evaluate(() => syncEngine.role())).toBe("read");
  await expect(kid.page.locator("body")).not.toHaveClass(/a11y-aids/);
  await kid.page.click("#settingsBtn");
  await expect(aidsSwitch(kid.page)).toBeEnabled();
  await kid.page.locator("label", { has: aidsSwitch(kid.page) }).click();
  await expect(kid.page.locator("body")).toHaveClass(/\ba11y-aids\b/);
  await expect(parent.page.locator("body")).toHaveClass(/\ba11y-aids\b/);
  await parent.context.close();
  await kid.context.close();
});

// Item G: a shared day is one background layer (base color + hard-stop
// gradient for the second triangle), with no overlay pseudo-elements at all —
// neither the removed a11y diagonal line (::before) nor a second stacked
// triangle (::after) whose antialiased edge could leave a seam. Checked at
// 3x, plain and with the aids, light and dark.
for (const scheme of ["light", "dark"]) {
  test.describe(`shared day at 3x (${scheme})`, () => {
    test.use({ deviceScaleFactor: 3, colorScheme: scheme, viewport: { width: 390, height: 844 } });
    for (const aids of [false, true]) {
      test(`one split layer, no overlay line${aids ? ", both initials" : ""}`, async ({ page }) => {
        await seed(page, { aids });
        expect(await page.evaluate(() => devicePixelRatio)).toBe(3);
        const cell = page.locator(`.day-cell[data-date="${KEYS.both}"]`);
        const r = await cell.evaluate((e) => ({
          before: getComputedStyle(e, "::before").content,
          after: getComputedStyle(e, "::after").content,
          image: getComputedStyle(e).backgroundImage,
          color: getComputedStyle(e).backgroundColor,
          first: e.style.getPropertyValue("--cell-first"),
        }));
        expect(r.before).toBe("none");
        expect(r.after).toBe("none");
        expect(r.image).toMatch(/^linear-gradient\(to right top, rgba\(0, 0, 0, 0\) 50%, rgb\([^)]+\) 50%\)$/);
        const probe = await page.evaluate((c) => {
          const i = document.createElement("i");
          i.style.color = c;
          document.body.append(i);
          const v = getComputedStyle(i).color;
          i.remove();
          return v;
        }, r.first);
        expect(r.color).toBe(probe);
        if (aids) await expect(cell.locator(".owner-mark")).toHaveText("MW");
        else await expect(cell.locator(".owner-mark")).toHaveCount(0);
      });
    }
  });
}
