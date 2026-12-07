// Multilingual UI (i18n.js + locales/*.js). English is the base language and
// fallback; on first launch the app follows the device language if it has a
// dictionary for it, else English. Einstellungen → Sprache picks a language
// (or "Automatic") device-locally under kk.lang, switching the UI at once.
//
// The rest of the suite runs on a German device (playwright.config.js
// `locale: "de-DE"`); these tests set the device languages themselves.
const fs = require("fs");
const path = require("path");
const { test, expect } = require("@playwright/test");
const { appFiles, readAppSource } = require("./support/app-source");

const ROOT = path.join(__dirname, "..");
const PLURAL_RE = /_(zero|one|two|few|many|other)$/;

test.use({ serviceWorkers: "block", viewport: { width: 390, height: 844 } });

// --- Dictionaries (Node only, no browser) -----------------------------------

function loadLocales() {
  return fs
    .readdirSync(path.join(ROOT, "locales"))
    .filter((f) => f.endsWith(".js"))
    .map((file) => ({ file, ...require(path.join(ROOT, "locales", file)) }));
}

/** base key -> { plural: Set(categories) | null, placeholders: Set } */
function shape(dict) {
  const keys = new Map();
  for (const [key, text] of Object.entries(dict)) {
    const m = PLURAL_RE.exec(key);
    const base = m ? key.slice(0, -m[0].length) : key;
    const entry = keys.get(base) || { plural: m ? new Set() : null, placeholders: new Set() };
    if (m) entry.plural.add(m[1]);
    for (const [, name] of String(text).matchAll(/\{(\w+)\}/g)) entry.placeholders.add(name);
    keys.set(base, entry);
  }
  return keys;
}

test("every dictionary has exactly the keys, placeholders and plural forms of English", () => {
  const locales = loadLocales();
  const en = locales.find((l) => l.code === "en");
  expect(en, "locales/en.js is the base language").toBeTruthy();
  const base = shape(en.dict);
  for (const { file, code, meta, dict } of locales) {
    expect(file, "file named after its language code").toBe(`${code}.js`);
    expect(meta.name, `${code}: own name`).toBeTruthy();
    expect(["ltr", "rtl"], `${code}: dir`).toContain(meta.dir);
    const categories = new Intl.PluralRules(meta.locale).resolvedOptions().pluralCategories;
    const own = shape(dict);
    expect([...own.keys()].sort(), `${code}: same keys as en`).toEqual([...base.keys()].sort());
    for (const [key, entry] of own) {
      const ref = base.get(key);
      expect([...entry.placeholders].sort(), `${code}: placeholders of ${key}`).toEqual([...ref.placeholders].sort());
      expect(Boolean(entry.plural), `${code}: ${key} plural in en and here`).toBe(Boolean(ref.plural));
      if (entry.plural) {
        // Exactly the categories this language's plural rules can select.
        expect([...entry.plural].sort(), `${code}: plural forms of ${key}`).toEqual([...categories].sort());
        expect(ref.placeholders.has("count"), `${key}: plural keys take {count}`).toBe(true);
      }
    }
    const empty = Object.entries(dict).filter(([, text]) => typeof text !== "string" || !text.trim());
    expect(empty, `${code}: empty texts`).toEqual([]);
  }
});

test("every key the app uses exists in English, and every English key is used", () => {
  const { dict } = require(path.join(ROOT, "locales", "en.js"));
  const bases = new Set(Object.keys(dict).map((k) => k.replace(PLURAL_RE, "")));
  const app = readAppSource();
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  const used = new Set([
    ...[...app.matchAll(/"((?:app|defaults|nav|aria|owner|tip|handover|stats|settings|note|share|notice|dialog|privacy|connect)\.[A-Za-z0-9.]+)"/g)].map((m) => m[1]),
    ...[...html.matchAll(/data-i18n(?:-aria-label|-placeholder)?="([^"]+)"/g)].map((m) => m[1]),
  ]);
  expect([...used].filter((k) => !bases.has(k)), "used but missing in en").toEqual([]);
  expect([...bases].filter((k) => !used.has(k)), "in en but never used").toEqual([]);
});

test("only English is a <script> in index.html (after i18n.js, before the app files); every dictionary is precached by sw.js and listed in I18n.languages with its meta", () => {
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  const sw = fs.readFileSync(path.join(ROOT, "sw.js"), "utf8");
  const scripts = [...html.matchAll(/<script src="([^"]+)"><\/script>/g)].map((m) => m[1]);
  expect(sw).toContain('"./i18n.js"');
  // The active language's file is loaded on demand (see i18n.js), not by a tag.
  expect(scripts.filter((s) => s.startsWith("locales/"))).toEqual(["locales/en.js"]);
  expect(scripts.indexOf("locales/en.js")).toBeGreaterThan(scripts.indexOf("i18n.js"));
  expect(scripts.indexOf("locales/en.js")).toBeLessThan(scripts.indexOf(appFiles()[0]));
  const locales = loadLocales();
  for (const { file } of locales) expect(sw, `locales/${file} in sw.js ASSETS`).toContain(`"./locales/${file}"`);
  // The static manifest the picker shows before any dictionary is loaded.
  const I18n = require(path.join(ROOT, "i18n.js"));
  expect(I18n.languages.map((l) => l.code).sort()).toEqual(locales.map((l) => l.code).sort());
  for (const { code, meta } of locales) {
    expect(I18n.languages.find((l) => l.code === code), `${code}: manifest = file meta`).toEqual({ code, ...meta });
  }
});

test("I18n: device matching, plurals, interpolation and fallback", () => {
  const I18n = require(path.join(ROOT, "i18n.js"));
  for (const { code, meta, dict } of loadLocales()) I18n.register(code, meta, dict);
  expect(I18n.match(["de-AT", "en"])).toBe("de");
  expect(I18n.match(["nl-NL", "en-GB"])).toBe("en");
  expect(I18n.match(["nl-NL"])).toBeNull();
  expect(I18n.match(["EN_us"])).toBe("en");
  I18n.setLanguage("de");
  expect(I18n.t("handover.inDays", { name: "Mama", count: 3 })).toBe("Wechsel zu Mama in 3 Tagen");
  expect(I18n.t("dialog.import.text", { count: 1 })).toMatch(/^Der Link enthält 1 Tag\./);
  I18n.setLanguage("en");
  expect(I18n.t("handover.inDays", { name: "Mom", count: 1 })).toBe("Switch to Mom in 1 day");
  expect(I18n.t("dialog.conflict.more", { count: 2 })).toBe("and 2 more");
  const warnings = [];
  const warn = console.warn;
  console.warn = (msg) => warnings.push(msg);
  try {
    expect(I18n.t("no.such.key")).toBe("no.such.key");
    expect(I18n.t("no.such.key")).toBe("no.such.key");
  } finally {
    console.warn = warn;
  }
  expect(warnings).toHaveLength(1); // once per key
});

// --- In the app -------------------------------------------------------------

async function newDevice(browser, { languages, lang, entries } = {}) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    serviceWorkers: "block",
    locale: languages[0],
  });
  await context.addInitScript(
    ({ languages, lang, entries }) => {
      Object.defineProperty(navigator, "languages", { get: () => languages });
      Object.defineProperty(navigator, "language", { get: () => languages[0] });
      if (!sessionStorage.getItem("seeded")) {
        sessionStorage.setItem("seeded", "1");
        if (lang) localStorage.setItem("kk.lang", lang);
        if (entries) localStorage.setItem("kk.entries", JSON.stringify(entries));
      }
    },
    { languages, lang, entries }
  );
  const page = await context.newPage();
  const warnings = [];
  page.on("console", (msg) => {
    if (msg.type() === "warning" && msg.text().includes("[i18n]")) warnings.push(msg.text());
  });
  await page.clock.setFixedTime(new Date("2026-12-06T12:00:00"));
  await page.goto("/index.html");
  await page.waitForSelector("#dayGrid .day-cell");
  return { context, page, warnings };
}

// The picker's languages after "Automatic", in order, each in its own name.
const PICKER_NAMES = ["English", "Deutsch", "Español", "Français", "Italiano", "Português", "Русский", "Türkçe", "Bahasa Indonesia", "한국어", "日本語", "简体中文", "हिन्दी", "العربية"];

async function openSettings(page) {
  await page.click("#settingsBtn");
  await expect(page.locator("#settingsDialog")).toHaveJSProperty("open", true);
}

async function openPicker(page) {
  await page.click("#languageBtn");
  await expect(page.locator("#languageDialog")).toHaveJSProperty("open", true);
}

test("an unsupported device language (nl-NL) gets English", async ({ browser }) => {
  const { context, page } = await newDevice(browser, { languages: ["nl-NL"] });
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(page.locator("html")).toHaveAttribute("dir", "ltr");
  await expect(page.locator("#monthTitle")).toHaveText("December 2026");
  await expect(page.locator("#todayBtn")).toHaveText("Today");
  await expect(page.locator("#paintModeBtn")).toHaveText("Select");
  await expect(page.locator("#settingsBtn")).toHaveAttribute("aria-label", "Settings");
  await expect(page.locator("#weekdayRow span").first()).toHaveText("Mon");
  await expect(page.locator("#p1Label")).toHaveText("Dad");
  await expect(page.locator("#notesHint .tip-title")).toHaveText("Assign days");
  expect(await page.evaluate(() => localStorage.getItem("kk.lang"))).toBeNull();
  await context.close();
});

test("German is picked automatically from ['de-AT', 'en']", async ({ browser }) => {
  const { context, page } = await newDevice(browser, { languages: ["de-AT", "en"] });
  await expect(page.locator("html")).toHaveAttribute("lang", "de");
  await expect(page.locator("#todayBtn")).toHaveText("Heute");
  await expect(page.locator("#weekdayRow span").first()).toHaveText("Mo");
  await expect(page.locator("#p1Label")).toHaveText("Papa");
  // Dates follow the device's own variant of the language.
  expect(await page.evaluate(() => I18n.locale())).toBe("de-AT");
  await context.close();
});

test("a stored choice wins over the device language", async ({ browser }) => {
  const { context, page } = await newDevice(browser, { languages: ["de-DE"], lang: "en" });
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(page.locator("#todayBtn")).toHaveText("Today");
  await expect(page.locator("#monthTitle")).toHaveText("December 2026");
  await context.close();
});

test("Einstellungen → Sprache: a row with the current language, a picker with Automatic first", { tag: "@ios" }, async ({ browser }) => {
  const { context, page } = await newDevice(browser, { languages: ["de-DE"] });
  await openSettings(page);
  await expect(page.locator("#languageBtn")).toHaveText(/^\s*Sprache\s*Deutsch\s*$/);
  await expect(page.locator("#languageBtn .row-chevron")).toBeVisible();
  await openPicker(page);
  await expect(page.locator("#languageDialogTitle")).toHaveText("Sprache");
  await expect(page.locator("#languageDoneBtn")).toHaveText("Fertig");
  const rows = page.locator("#languageList .choice-row");
  await expect(rows).toHaveText(["Automatisch", ...PICKER_NAMES]);
  await expect(page.getByRole("radiogroup", { name: "Sprache" })).toBeVisible();
  await expect(page.getByRole("radio", { name: "Automatisch" })).toBeChecked();
  await expect(page.getByRole("radio", { name: "Deutsch" })).not.toBeChecked();
  // Each language's name is marked up in that language.
  await expect(rows.nth(1).locator(".row-label")).toHaveAttribute("lang", "en");
  await expect(rows.nth(2).locator(".row-label")).toHaveAttribute("lang", "de");
  // Only the checked row shows its checkmark.
  const checks = await rows.evaluateAll((els) => els.map((e) => getComputedStyle(e.querySelector(".row-check")).visibility));
  expect(checks).toEqual(["visible", ...PICKER_NAMES.map(() => "hidden")]);
  // Done closes the picker, Settings stays open underneath.
  await page.click("#languageDoneBtn");
  await expect(page.locator("#languageDialog")).toHaveJSProperty("open", false);
  await expect(page.locator("#settingsDialog")).toHaveJSProperty("open", true);
  await context.close();
});

test("choosing English switches the whole UI at once, without a reload, and sticks", { tag: "@ios" }, async ({ browser }) => {
  const { context, page } = await newDevice(browser, {
    languages: ["de-DE"],
    entries: { "2026-12-06": "p1", "2026-12-07": "p1", "2026-12-08": "p1", "2026-12-09": "p2" },
  });
  await expect(page.locator("#handoverLabel")).toHaveText("Wechsel zu Mama in 3 Tagen");
  await page.evaluate(() => (window.__noReload = true));
  await openSettings(page);
  await openPicker(page);
  await page.getByRole("radio", { name: "English" }).click();
  // The picker and the Settings sheet under it are re-worded live.
  await expect(page.getByRole("radio", { name: "English" })).toBeChecked();
  await expect(page.locator("#languageDialogTitle")).toHaveText("Language");
  await expect(page.locator("#languageList .choice-row").first()).toHaveText("Automatic");
  await expect(page.locator("#languageDoneBtn")).toHaveText("Done");
  await expect(page.locator("#settingsDialogTitle")).toHaveText("Settings");
  await expect(page.locator("#languageBtn")).toHaveText(/^\s*Language\s*English\s*$/);
  await expect(page.locator("#syncCreateBtn")).toHaveText("Set up shared calendar");
  await expect(page.locator("#notificationsHint")).toHaveText(/^Needs a shared calendar first\./);
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  expect(await page.evaluate(() => localStorage.getItem("kk.lang"))).toBe("en");
  await page.click("#languageDoneBtn");
  await page.click("#settingsDoneBtn");
  // The main screen behind it too.
  await expect(page.locator("#monthTitle")).toHaveText("December 2026");
  await expect(page.locator("#weekdayRow span").first()).toHaveText("Mon");
  await expect(page.locator("#handoverLabel")).toHaveText("Switch to Mama in 3 days"); // names are data, not UI text
  await expect(page.locator("#statsPeriod")).toHaveText("Nights");
  await expect(page.locator("#prevMonth")).toHaveAttribute("aria-label", "Previous month");
  await expect(page.locator('[data-date="2026-12-07"]')).toHaveAttribute("aria-label", "Monday, December 7, 2026, Papa");
  // A dialog opened afterwards.
  await page.click("#shareBtn");
  await expect(page.locator("#shareDialogTitle")).toHaveText("Share December 2026");
  await expect(page.locator('#shareDialog button[value="image"]')).toHaveText("Share as image");
  await expect(page.locator('#shareDialog button[value="cancel"]')).toHaveText("Cancel");
  expect(await page.evaluate(() => window.__noReload)).toBe(true);
  // Device-local: not part of the settings that sync and backups carry.
  expect(await page.evaluate(() => Object.keys(syncSnapshot().settings).sort())).toEqual(["p1Color", "p1Name", "p2Color", "p2Name"]);
  await page.keyboard.press("Escape");
  await page.reload();
  await page.waitForSelector("#dayGrid .day-cell");
  await expect(page.locator("#todayBtn")).toHaveText("Today");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await context.close();
});

test("'Automatic' removes the stored choice and follows the device again", { tag: "@ios" }, async ({ browser }) => {
  const { context, page } = await newDevice(browser, { languages: ["de-DE"], lang: "en" });
  await expect(page.locator("#todayBtn")).toHaveText("Today");
  await openSettings(page);
  await openPicker(page);
  await expect(page.getByRole("radio", { name: "English" })).toBeChecked();
  await page.getByRole("radio", { name: "Automatic" }).click();
  await expect(page.getByRole("radio", { name: "Automatisch" })).toBeChecked();
  expect(await page.evaluate(() => localStorage.getItem("kk.lang"))).toBeNull();
  await expect(page.locator("html")).toHaveAttribute("lang", "de");
  await expect(page.locator("#todayBtn")).toHaveText("Heute");
  await context.close();
});

test("the picker follows the radiogroup keyboard pattern", async ({ browser }) => {
  const { context, page } = await newDevice(browser, { languages: ["de-DE"] });
  await openSettings(page);
  await openPicker(page);
  const tabIndexes = await page.locator("#languageList .choice-row").evaluateAll((els) => els.map((e) => e.tabIndex));
  expect(tabIndexes).toEqual([0, ...PICKER_NAMES.map(() => -1)]);
  await page.getByRole("radio", { name: "Automatisch" }).focus();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("radio", { name: "English" })).toBeFocused();
  await expect(page.getByRole("radio", { name: "English" })).toBeChecked();
  await expect(page.locator("#todayBtn")).toHaveText("Today");
  await context.close();
});

// Visible text plus accessible names on the main screen, the settings sheet
// and the share dialog, for a no-leftovers spot check.
async function collectTexts(page) {
  const grab = () =>
    page.evaluate(() => {
      const out = [];
      const visible = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
      for (const el of document.querySelectorAll("body *")) {
        if (!visible(el)) continue;
        for (const node of el.childNodes) if (node.nodeType === 3 && node.textContent.trim()) out.push(node.textContent.trim());
        for (const attr of ["aria-label", "placeholder"]) if (el.getAttribute(attr)) out.push(el.getAttribute(attr));
      }
      return out;
    });
  const texts = [...(await grab())];
  await openSettings(page);
  texts.push(...(await grab()));
  await page.keyboard.press("Escape");
  await page.click("#shareBtn");
  texts.push(...(await grab()));
  await page.keyboard.press("Escape");
  return texts;
}

const GERMAN = /[äöüß]|\b(und|der|die|das|nicht|Tage|Tagen|Nächte|Kalender|Einstellungen|Heute|Fertig|Abbrechen|Teilen|Wechsel|Notiz|Personen|Sprache|Papa|Mama)\b/;
const ENGLISH = /\b(the|and|Settings|Today|Done|Cancel|Share|Select|Nights|Switch|Note|People|Language|Calendar|Backup|Dad|Mom)\b/;

for (const [lang, device, leftover] of [
  ["en", ["en-US"], GERMAN],
  ["de", ["de-DE"], ENGLISH],
]) {
  test(`no leftover text from the other language (${lang})`, async ({ browser }) => {
    const { context, page, warnings } = await newDevice(browser, {
      languages: device,
      entries: { "2026-12-07": "p1", "2026-12-08": "both", "2026-12-09": "p2" },
    });
    const texts = await collectTexts(page);
    expect(texts.length).toBeGreaterThan(40);
    // The language picker's rows are each in their own language on purpose.
    const offenders = texts.filter((s) => leftover.test(s) && !["English", "Deutsch"].includes(s));
    expect(offenders).toEqual([]);
    expect(warnings).toEqual([]);
    await context.close();
  });
}

test("no raw keys or missing-translation warnings during a smoke pass in both languages", async ({ browser }) => {
  const { context, page, warnings } = await newDevice(browser, {
    languages: ["en-US"],
    entries: { "2026-12-07": "p1", "2026-12-08": "both", "2026-12-09": "p2" },
  });
  await page.evaluate(() => {
    localStorage.setItem("kk.notes", JSON.stringify({ "2026-12-08": "Dentist" }));
  });
  const keyLike = /^(app|defaults|nav|aria|owner|tip|handover|stats|settings|note|share|notice|dialog|connect)\.[A-Za-z0-9.]+$/;
  const rawKeys = [];
  const sweep = async () => {
    const found = await page.evaluate((src) => {
      const re = new RegExp(src);
      const out = [];
      for (const el of document.querySelectorAll("*")) {
        for (const node of el.childNodes) if (node.nodeType === 3 && re.test(node.textContent.trim())) out.push(node.textContent.trim());
        for (const attr of ["aria-label", "placeholder", "title"]) if (re.test(el.getAttribute(attr) || "")) out.push(el.getAttribute(attr));
      }
      for (const word of String(document.title).split(" ")) if (re.test(word)) out.push(word);
      return out;
    }, keyLike.source);
    rawKeys.push(...found);
  };
  for (const lang of ["en", "de"]) {
    await page.evaluate((l) => I18n.setLanguage(l), lang);
    await page.reload();
    await page.waitForSelector("#dayGrid .day-cell");
    await sweep();
    // Dialogs and messages the app words itself.
    await openSettings(page);
    await openPicker(page);
    await sweep();
    await page.click("#languageDoneBtn");
    await page.evaluate(() => {
      setSyncNotice("notice.linkCopied");
    });
    await sweep();
    await page.click("#settingsDoneBtn");
    await page.click("#shareBtn");
    await sweep();
    await page.keyboard.press("Escape");
    await page.locator('[data-date="2026-12-08"]').press(" ");
    await expect(page.locator("#noteDialog")).toHaveJSProperty("open", true);
    await sweep();
    await page.click("#noteDeleteBtn");
    await expect(page.locator("#confirmDialog")).toHaveJSProperty("open", true);
    await sweep();
    await page.locator('#confirmDialog button[value="decline"]').click();
    await page.keyboard.press("Escape");
    await page.evaluate(() => {
      resolveSyncConflicts([
        { key: "d:2026-12-08", mine: { o: "p1", n: "x" }, theirs: { o: "both" } },
        { key: "settings", mine: {}, theirs: {} },
        ...["d:2026-12-01", "d:2026-12-02", "d:2026-12-03", "d:2026-12-04"].map((key) => ({ key, mine: null, theirs: { o: "p2" } })),
      ]);
    });
    await expect(page.locator("#conflictDialog")).toHaveJSProperty("open", true);
    await sweep();
    await page.keyboard.press("Escape");
  }
  // And every key of every dictionary, as the app would ask for it.
  const raw = await page.evaluate(async () => {
    const out = [];
    for (const lang of I18n.languages.map((l) => l.code)) {
      await I18n.setLanguage(lang);
      for (const key of Object.keys(I18n.dictionaries.en)) {
        const base = key.replace(/_(zero|one|two|few|many|other)$/, "");
        for (const count of [0, 1, 2, 5, 11, 100]) if (I18n.t(base, { count }) === base) out.push(`${lang}:${base}`);
      }
    }
    return out;
  });
  expect(raw).toEqual([]);
  expect(rawKeys).toEqual([]);
  expect(warnings).toEqual([]);
  await context.close();
});
