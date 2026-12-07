// Keyboard and focus, in every language where it matters:
// - a Tab / Shift+Tab walk over the whole main screen (LTR and RTL, light
//   and dark): every stop shows a ring of at least 2px with 3:1 contrast
//   against what is behind it, the order follows the screen, nothing traps;
// - arrow keys move between days the way the month is drawn;
// - every sheet, action sheet and alert takes focus on open, keeps Tab
//   inside, closes on Escape and gives focus back to the control that
//   opened it (also after a tap in WebKit, where the ring then stays quiet);
// - accessible names contain the visible text (WCAG 2.5.3) in all 14
//   languages, day labels carry date, owner, note and "today", and a
//   language switch updates <html lang/dir>.
const fs = require("fs");
const path = require("path");
const { test, expect, webkit } = require("@playwright/test");

const ROOT = path.join(__dirname, "..");
const LANGUAGES = ["en", "de", "es", "fr", "it", "pt", "ru", "tr", "id", "ko", "ja", "zh-Hans", "hi", "ar"];
const NOW = new Date("2026-08-12T12:00:00");
const TODAY = "2026-08-12";
const NOTE_DATE = "2026-08-14";
const NOTE = "Kinderarzt 15 Uhr";
const SEED = {
  entries: { "2026-08-10": "p1", "2026-08-11": "p1", "2026-08-12": "p2", "2026-08-13": "both", "2026-08-14": "p2" },
  notes: { [NOTE_DATE]: NOTE },
};

function dictionaries() {
  const out = {};
  for (const file of fs.readdirSync(path.join(ROOT, "locales"))) {
    const { code, meta, dict } = require(path.join(ROOT, "locales", file));
    out[code] = { meta, dict };
  }
  return out;
}

async function newDevice(browser, { lang = "de", locale, scheme = "light", hintDismissed = false } = {}) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    serviceWorkers: "block",
    colorScheme: scheme,
    reducedMotion: "reduce",
    locale: locale || (lang === "zh-Hans" ? "zh-CN" : lang),
  });
  await context.clock.setFixedTime(NOW);
  await context.addInitScript(
    ({ lang, seed, hintDismissed }) => {
      if (sessionStorage.getItem("seeded")) return;
      sessionStorage.setItem("seeded", "1");
      if (lang) localStorage.setItem("kk.lang", lang);
      localStorage.setItem("kk.entries", JSON.stringify(seed.entries));
      localStorage.setItem("kk.notes", JSON.stringify(seed.notes));
      if (hintDismissed) localStorage.setItem("kk.notesHintDismissed", "1");
    },
    { lang: locale ? null : lang, seed: SEED, hintDismissed }
  );
  const page = await context.newPage();
  await page.goto("/index.html", { waitUntil: "load" });
  await page.waitForFunction(() => document.getElementById("dayGrid").children.length > 0);
  return { context, page };
}

/** What has focus: a stable key, its box, and its ring against what is behind it. */
function focusInfo(page) {
  return page.evaluate(() => {
    const el = document.activeElement;
    // rgb()/rgba(), or color(srgb r g b / a) with 0..1 channels.
    const parse = (c) => {
      const m = c.match(/[\d.]+/g)?.map(Number) || [0, 0, 0, 0];
      const k = c.startsWith("color(") ? 255 : 1;
      return { r: m[0] * k, g: m[1] * k, b: m[2] * k, a: m.length > 3 ? m[3] : 1 };
    };
    const over = (top, bottom) => ({
      r: top.r * top.a + bottom.r * (1 - top.a),
      g: top.g * top.a + bottom.g * (1 - top.a),
      b: top.b * top.a + bottom.b * (1 - top.a),
      a: 1,
    });
    // The opaque background an element sits on, composited bottom-up.
    const backdrop = (node) => {
      const layers = [];
      for (let n = node; n && n.nodeType === 1; n = n.parentElement) layers.push(parse(getComputedStyle(n).backgroundColor));
      let color = parse(getComputedStyle(document.documentElement).backgroundColor);
      if (color.a === 0) color = { r: 255, g: 255, b: 255, a: 1 };
      for (const layer of layers.reverse()) if (layer.a > 0) color = over(layer, color);
      return color;
    };
    const lum = ({ r, g, b }) => {
      const f = (v) => ((v /= 255) <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const ratio = (x, y) => {
      const [a, b] = [lum(x), lum(y)];
      return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    };
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    const key = el === document.body ? "body" : el.dataset?.date ? `cell:${el.dataset.date}` : el.id ? `#${el.id}` : el.className;
    if (el === document.body) return { key };
    const width = parseFloat(style.outlineWidth) || 0;
    const offset = parseFloat(style.outlineOffset) || 0;
    // An inset ring is seen against the element's own fill, an outset one
    // against what is around it; opacity (days of other months) fades both.
    let opacity = 1;
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) opacity *= Number(getComputedStyle(n).opacity);
    const around = backdrop(el.parentElement);
    const behind = offset < 0 ? backdrop(el) : around;
    const ring = parse(style.outlineColor);
    const seenRing = over({ ...ring, a: ring.a * opacity }, around);
    const seenBehind = offset < 0 ? over({ ...behind, a: opacity }, around) : behind;
    return {
      key,
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height / 2,
      ring: style.outlineStyle !== "none" ? width : 0,
      contrast: Math.round(ratio(seenRing, seenBehind) * 100) / 100,
      inDialog: el.closest("dialog")?.id || null,
    };
  });
}

async function tabWalk(page, key = "Tab", max = 90) {
  const stops = [];
  for (let i = 0; i < max; i++) {
    await page.keyboard.press(key);
    const info = await focusInfo(page);
    if (info.key === "body") continue; // focus left the page for the browser's own UI
    if (stops.length && info.key === stops[0].key) break; // wrapped around: no trap
    stops.push(info);
  }
  return stops;
}

for (const lang of ["en", "ar"]) {
  for (const scheme of ["light", "dark"]) {
    test(`Tab walk over the main screen: ring on every stop, screen order, no trap (${lang}, ${scheme})`, async ({ browser }) => {
      const { context, page } = await newDevice(browser, { lang, scheme });
      const rtl = lang === "ar";
      const forward = await tabWalk(page);
      const keys = forward.map((s) => s.key);

      // Every control is reached exactly once per round.
      expect(new Set(keys).size).toBe(keys.length);
      const cells = await page.$$eval("#dayGrid .day-cell", (els) => els.map((e) => `cell:${e.dataset.date}`));
      expect(keys).toEqual(["#settingsBtn", "#paintModeBtn", "#shareBtn", "#prevMonth", "#nextMonth", ...cells, "#notesHintDismiss", "#p1Brush"]);

      for (const stop of forward) {
        expect.soft(stop.ring, `${stop.key}: ring width`).toBeGreaterThanOrEqual(2);
        expect.soft(stop.contrast, `${stop.key}: ring contrast`).toBeGreaterThanOrEqual(3);
      }

      // Order follows the screen: along the top bar and along each week
      // toward the inline end (rightward in LTR, leftward in RTL).
      const sign = rtl ? -1 : 1;
      const top = forward.slice(0, 3);
      expect(sign * (top[1].x - top[0].x)).toBeGreaterThan(0);
      expect(sign * (top[2].x - top[1].x)).toBeGreaterThan(0);
      const days = forward.filter((s) => s.key.startsWith("cell:"));
      for (let i = 1; i < days.length; i++) {
        const sameWeek = Math.abs(days[i].y - days[i - 1].y) < 5;
        if (sameWeek) expect(sign * (days[i].x - days[i - 1].x), `${days[i].key} after ${days[i - 1].key}`).toBeGreaterThan(0);
        else expect(days[i].y).toBeGreaterThan(days[i - 1].y);
      }

      // Shift+Tab walks the same stops backwards.
      const backward = await tabWalk(page, "Shift+Tab");
      expect(new Set(backward.map((s) => s.key))).toEqual(new Set(keys));
      const back = backward.map((s) => s.key);
      const start = keys.indexOf(back[0]);
      const expectedBack = [...keys.slice(0, start + 1).reverse(), ...keys.slice(start + 1).reverse()];
      expect(back).toEqual(expectedBack);
      await context.close();
    });
  }
}

test("arrow keys move between days as drawn: LTR right = next day, RTL left = next day, up/down a week", async ({ browser }) => {
  for (const lang of ["de", "ar"]) {
    const { context, page } = await newDevice(browser, { lang });
    const focused = () => page.evaluate(() => document.activeElement.dataset.date);
    await page.locator(`.day-cell[data-date="${TODAY}"]`).focus();
    await page.keyboard.press(lang === "ar" ? "ArrowLeft" : "ArrowRight");
    expect(await focused()).toBe("2026-08-13");
    await page.keyboard.press(lang === "ar" ? "ArrowRight" : "ArrowLeft");
    expect(await focused()).toBe(TODAY);
    await page.keyboard.press("ArrowDown");
    expect(await focused()).toBe("2026-08-19");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowUp");
    expect(await focused()).toBe("2026-08-05");
    // Nothing was assigned on the way, and the page did not scroll.
    expect(await page.evaluate(() => [state.entries["2026-08-13"], window.scrollY])).toEqual(["both", 0]);
    await context.close();
  }
});

test("the month is a group named by its title; the weekday heads are visual only", async ({ page }) => {
  await page.goto("/index.html");
  await page.waitForSelector(".day-cell");
  const grid = page.locator("#dayGrid");
  await expect(grid).toHaveAttribute("role", "group");
  await expect(grid).toHaveAccessibleName(await page.locator("#monthTitle").textContent());
  await expect(page.locator("#weekdayRow")).toHaveAttribute("aria-hidden", "true");
});

// --- Dialogs: focus in, Tab stays in, Escape out, focus back ------------------

/** Each modal, how to open it, and where focus must land when it closes. */
const DIALOGS = [
  { id: "settingsDialog", open: (p) => p.click("#settingsBtn"), back: "#settingsBtn" },
  { id: "shareDialog", open: (p) => p.click("#shareBtn"), back: "#shareBtn" },
  {
    id: "noteDialog",
    open: async (p) => {
      await p.locator(`.day-cell[data-date="${NOTE_DATE}"]`).focus();
      await p.keyboard.press(" ");
    },
    back: `.day-cell[data-date="${NOTE_DATE}"]`,
  },
  {
    id: "confirmDialog",
    open: async (p) => {
      await p.locator("#undoBtn").evaluate((b) => (b.disabled = false));
      await p.focus("#undoBtn");
      await p.evaluate(() => {
        void askConfirm({ title: "T", text: "X", accept: "OK" });
      });
    },
    back: "#undoBtn",
  },
  {
    id: "conflictDialog",
    open: async (p) => {
      await p.focus("#shareBtn");
      await p.evaluate(() => {
        void resolveSyncConflicts([{ key: "d:2026-08-14", mine: { o: "p1" }, theirs: { o: "p2" } }]);
      });
    },
    back: "#shareBtn",
  },
  {
    id: "infoDialog",
    open: async (p) => {
      await p.focus("#prevMonth");
      await p.evaluate(() => {
        void askInfo({ title: "T", text: "X", detail: "https://example.org" });
      });
    },
    back: "#prevMonth",
  },
];

for (const d of DIALOGS) {
  test(`${d.id}: focus moves in, Tab and Shift+Tab stay inside, Escape closes, focus returns`, async ({ browser }) => {
    const { context, page } = await newDevice(browser, { hintDismissed: true });
    await d.open(page);
    const dialog = page.locator(`#${d.id}`);
    await expect(dialog).toHaveJSProperty("open", true);
    expect(await page.evaluate((id) => document.getElementById(id).contains(document.activeElement), d.id)).toBe(true);
    for (const key of ["Tab", "Shift+Tab"]) {
      const visited = new Set();
      for (let i = 0; i < 30; i++) {
        await page.keyboard.press(key);
        const info = await focusInfo(page);
        if (info.key === "body") continue; // the browser's own UI, between rounds
        expect(info.inDialog, `${key} #${i} left the dialog for ${info.key}`).toBe(d.id);
        visited.add(info.key);
      }
      expect(visited.size).toBeGreaterThan(0);
    }
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveJSProperty("open", false);
    await expect(page.locator(d.back)).toBeFocused();
    await context.close();
  });
}

test("sheets over Settings: Escape closes only the top one; focus goes back row by row, then to the gear", async ({ browser }) => {
  const { context, page } = await newDevice(browser);
  await page.click("#settingsBtn");
  for (const [row, id] of [["#languageBtn", "languageDialog"], ["#privacyBtn", "privacyDialog"], ["#connectLinkBtn", "connectDialog"]]) {
    await page.click(row);
    await expect(page.locator(`#${id}`)).toHaveJSProperty("open", true);
    expect(await page.evaluate((id) => document.getElementById(id).contains(document.activeElement), id)).toBe(true);
    await page.keyboard.press("Escape");
    await expect(page.locator(`#${id}`)).toHaveJSProperty("open", false);
    await expect(page.locator("#settingsDialog")).toHaveJSProperty("open", true);
    await expect(page.locator(row)).toBeFocused();
  }
  // Done (a click) instead of Escape: focus back on the gear all the same.
  await page.click("#settingsDoneBtn");
  await expect(page.locator("#settingsBtn")).toBeFocused();
  await context.close();
});

test("an alert asked from a sheet hands focus back to the sheet's button, and the sheet's close back to the day", async ({ browser }) => {
  const { context, page } = await newDevice(browser);
  const cell = `.day-cell[data-date="${NOTE_DATE}"]`;
  await page.locator(cell).focus();
  await page.keyboard.press(" ");
  await page.click("#noteDeleteBtn");
  await expect(page.locator("#confirmDialog")).toHaveJSProperty("open", true);
  // A dialog's "close" event comes a task after it closed; reopening the
  // same alert before that (only a script is that fast) would hand the old
  // answer to the new question (showDialogAndWait()). Wait for it.
  await page.evaluate(() => {
    window.__confirmClosed = false;
    document.getElementById("confirmDialog").addEventListener("close", () => (window.__confirmClosed = true), { once: true });
  });
  await page.keyboard.press("Escape");
  await expect(page.locator("#noteDeleteBtn")).toBeFocused();
  await page.waitForFunction(() => window.__confirmClosed);
  await page.click("#noteDeleteBtn");
  await page.click("#confirmAcceptBtn");
  await expect(page.locator("#noteDialog")).toHaveJSProperty("open", false);
  // The note goes on the dialog's "close" event, a task after it closed.
  await expect.poll(() => page.evaluate((d) => state.notes[d] ?? null, NOTE_DATE)).toBeNull();
  // The grid was rebuilt (the note is gone): the new cell for that day has focus.
  await expect(page.locator(`${cell}:not([data-has-note="1"])`)).toBeFocused();
  // Saving with the button returns there as well.
  await page.keyboard.press(" ");
  await page.fill("#noteInput", "Neu");
  await page.click('#noteDialog button[value="save"]');
  await expect(page.locator(cell)).toBeFocused();
  await context.close();
});

test("WebKit: after a tap the opener gets focus back without a ring; after Escape with a ring", async () => {
  let browser;
  try {
    browser = await webkit.launch();
  } catch {
    test.skip(true, "WebKit is not installed (npx playwright install webkit)");
  }
  const context = await browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 }, locale: "de-DE", serviceWorkers: "block", reducedMotion: "reduce" });
  const page = await context.newPage();
  await page.goto("/index.html");
  await page.waitForSelector(".day-cell");
  const focus = () =>
    page.evaluate(() => {
      const a = document.activeElement;
      return { key: a.id || a.dataset.date || a.tagName, ring: getComputedStyle(a).outlineStyle !== "none" };
    });
  // Without this a tap leaves focus on <body>: WebKit doesn't focus a
  // tapped button, so the native dialog focus restore has nothing to go to.
  await page.tap("#settingsBtn");
  await page.waitForSelector("#settingsDialog[open]");
  await page.tap("#settingsDoneBtn");
  await expect.poll(focus).toEqual({ key: "settingsBtn", ring: false });

  await page.tap("#shareBtn");
  await page.waitForSelector("#shareDialog[open]");
  await page.tap('#shareDialog button[value="cancel"]');
  await expect.poll(focus).toEqual({ key: "shareBtn", ring: false });

  const today = await page.evaluate(() => dateKey(new Date()));
  await page.evaluate(() => openNoteDialog(new Date()));
  await page.waitForSelector("#noteDialog[open]");
  await page.fill("#noteInput", "Hallo");
  await page.tap('#noteDialog button[value="save"]');
  await expect.poll(focus).toEqual({ key: today, ring: false });
  // The next key press brings the ring back.
  await page.keyboard.press("Shift");
  await expect.poll(focus).toEqual({ key: today, ring: true });

  await page.focus("#settingsBtn");
  await page.keyboard.press("Enter");
  await page.waitForSelector("#settingsDialog[open]");
  await page.keyboard.press("Escape");
  await expect.poll(focus).toEqual({ key: "settingsBtn", ring: true });
  await browser.close();
});

// --- Names in every language -----------------------------------------------------

test("in all 14 languages every accessible name contains the visible text (WCAG 2.5.3)", async ({ browser }) => {
  const problems = [];
  for (const lang of LANGUAGES) {
    const { context, page } = await newDevice(browser, { lang });
    const scan = (where) =>
      page.evaluate((where) => {
        const out = [];
        const visibleText = (el) => {
          const clone = el.cloneNode(true);
          clone.querySelectorAll("[aria-hidden='true'], .visually-hidden").forEach((n) => n.remove());
          return clone.textContent.replace(/\s+/g, " ").trim();
        };
        // Controls named from their content; a labelled group (the brush
        // radiogroup) shows its radios' text, not its own name.
        for (const el of document.querySelectorAll("button[aria-label], a[aria-label], [role=button][aria-label], [role=radio][aria-label], [role=switch][aria-label], [role=checkbox][aria-label]")) {
          if (!el.getClientRects().length) continue;
          const text = visibleText(el);
          const label = el.getAttribute("aria-label");
          if (text && !label.toLocaleLowerCase().includes(text.toLocaleLowerCase())) out.push(`${where}: ${el.id || el.dataset.date || el.className} shows "${text}" but is named "${label}"`);
        }
        return out;
      }, where);
    problems.push(...(await scan(`${lang} main`)).map((p) => p));
    await page.click("#paintModeBtn");
    const name = await page.locator("#paintModeBtn").evaluate((b) => b.textContent);
    await expect(page.getByRole("button", { name, exact: true })).toBeVisible();
    await page.click("#paintModeBtn");
    await page.click("#settingsBtn");
    problems.push(...(await scan(`${lang} settings`)));
    await context.close();
  }
  expect(problems).toEqual([]);
});

test("a device whose locale writes other digits (ar-EG) shows the day numbers in the digits it speaks", async ({ browser }) => {
  const { context, page } = await newDevice(browser, { locale: "ar-EG" });
  const cell = page.locator(`.day-cell[data-date="${TODAY}"]`);
  const num = await cell.locator(".num").textContent();
  expect(num).toBe(new Intl.NumberFormat("ar-EG").format(12));
  await expect(cell).toHaveAttribute("aria-label", new RegExp(num));
  await context.close();
});

test("in all 14 languages a day's label says date, owner, note and today; html lang/dir and the title follow a switch", async ({ browser }) => {
  const dicts = dictionaries();
  const { context, page } = await newDevice(browser, { lang: "en" });
  await page.click("#settingsBtn");
  await page.click("#languageBtn");
  for (const lang of LANGUAGES) {
    const { meta, dict } = dicts[lang];
    const row = page.locator(`#languageList [data-lang="${lang}"]`);
    // Each language's own name is marked up in that language and direction.
    await expect(row.locator(".row-label")).toHaveAttribute("lang", lang);
    await expect(row.locator(".row-label")).toHaveAttribute("dir", meta.dir || "ltr");
    await row.click();
    await expect(row).toHaveAttribute("aria-checked", "true");
    await expect(row).toBeFocused();
    await expect(page.locator("html")).toHaveAttribute("lang", lang);
    await expect(page.locator("html")).toHaveAttribute("dir", meta.dir || "ltr");
    // The brand name is the same in every language; the title is still the
    // dictionary's (re-applied on every switch).
    expect(await page.title()).toBe(dict["app.title"]);

    const labels = await page.evaluate(
      ({ today, noteDate }) => ({
        today: document.querySelector(`.day-cell[data-date="${today}"]`).getAttribute("aria-label"),
        note: document.querySelector(`.day-cell[data-date="${noteDate}"]`).getAttribute("aria-label"),
        full: formatFullDate(parseDateKey(noteDate)),
        p2: nameOf("p2"),
      }),
      { today: TODAY, noteDate: NOTE_DATE }
    );
    expect(labels.today, lang).toContain(dict["aria.today"]);
    expect(labels.today, lang).toContain(labels.p2);
    expect(labels.note, lang).toContain(labels.full);
    expect(labels.note, lang).toContain(labels.p2);
    expect(labels.note, lang).toContain(NOTE);
    expect(labels.note, lang).toContain(dict["aria.dayNote"].replace("{note}", NOTE));
  }
  await context.close();
});
