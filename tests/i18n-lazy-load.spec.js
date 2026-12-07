// Only the needed dictionaries are loaded: locales/en.js (base and fallback)
// by index.html, the active language's file before the first render (i18n.js
// writes it in while the page parses), any other one when it is picked.
// Every file stays in the service worker's precache, so a language never used
// before still switches offline. A dictionary that can't be loaded changes
// nothing.
const path = require("path");
const { test, expect } = require("@playwright/test");
const { afterPageTimers } = require("./support/page-probes");

const ROOT = path.join(__dirname, "..");
const dict = (code) => require(path.join(ROOT, "locales", `${code}.js`)).dict;

async function newDevice(browser, { languages, serviceWorkers = "block" }) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers, locale: languages[0] });
  await context.addInitScript((languages) => {
    Object.defineProperty(navigator, "languages", { get: () => languages });
    Object.defineProperty(navigator, "language", { get: () => languages[0] });
    // What the app shows the moment its first render is done (init() runs
    // while the page parses, so before DOMContentLoaded).
    document.addEventListener("DOMContentLoaded", () => {
      window.__firstRender = {
        lang: document.documentElement.lang,
        dir: document.documentElement.dir,
        text: document.body.innerText,
      };
    });
  }, languages);
  const page = await context.newPage();
  const locales = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith("/locales/")) locales.push(pathname);
  });
  const warnings = [];
  page.on("console", (msg) => {
    if (msg.text().includes("[i18n]") || msg.type() === "error") warnings.push(msg.text());
  });
  page.on("pageerror", (error) => warnings.push(String(error)));
  await page.clock.setFixedTime(new Date("2026-12-06T12:00:00"));
  await page.goto("/index.html");
  await page.waitForSelector("#dayGrid .day-cell");
  return { context, page, locales, warnings };
}

async function openPicker(page) {
  await page.click("#settingsBtn");
  await page.click("#languageBtn");
  await expect(page.locator("#languageDialog")).toHaveJSProperty("open", true);
}

test("an Arabic device loads only en.js and ar.js, and the first render is Arabic and right-to-left", async ({ browser }) => {
  const { context, page, locales, warnings } = await newDevice(browser, { languages: ["ar-SA"] });
  expect(locales.sort()).toEqual(["/locales/ar.js", "/locales/en.js"]);
  const first = await page.evaluate(() => window.__firstRender);
  expect(first.lang).toBe("ar");
  expect(first.dir).toBe("rtl");
  // No English text (where Arabic says something else) and no raw keys.
  const en = dict("en");
  const ar = dict("ar");
  const english = Object.entries(en)
    .filter(([key, text]) => ar[key] !== text && !text.includes("{") && text.length >= 4)
    .map(([, text]) => text);
  expect(english.filter((text) => first.text.includes(text))).toEqual([]);
  expect(first.text).not.toMatch(/\b(app|nav|aria|owner|tip|handover|stats|settings|note|share|notice|dialog|privacy)\.[a-z]/);
  expect(first.text).toContain(ar["nav.today"]);
  expect(warnings).toEqual([]);
  // The picker still lists all 14 languages, each in its own name.
  await openPicker(page);
  await expect(page.locator("#languageList .choice-row")).toHaveCount(15);
  await context.close();
});

test("a German device loads only en.js and de.js; an English one only en.js", async ({ browser }) => {
  for (const [languages, expected] of [
    [["de-DE"], ["/locales/de.js", "/locales/en.js"]],
    [["en-GB"], ["/locales/en.js"]],
    [["nl-NL"], ["/locales/en.js"]], // no Dutch: English, nothing else
  ]) {
    const { context, locales, warnings } = await newDevice(browser, { languages });
    expect(locales.sort(), String(languages)).toEqual(expected);
    expect(warnings).toEqual([]);
    await context.close();
  }
});

test("picking Japanese loads only ja.js, then switches the UI live", async ({ browser }) => {
  const { context, page, locales, warnings } = await newDevice(browser, { languages: ["ar-SA"] });
  await openPicker(page);
  locales.length = 0;
  await page.click('#languageList [data-lang="ja"]');
  await expect(page.locator("html")).toHaveAttribute("lang", "ja");
  await expect(page.locator("html")).toHaveAttribute("dir", "ltr");
  await expect(page.locator("#todayBtn")).toHaveText(dict("ja")["nav.today"]);
  await expect(page.locator('#languageList [data-lang="ja"]')).toHaveAttribute("aria-checked", "true");
  expect(await page.evaluate(() => localStorage.getItem("kk.lang"))).toBe("ja");
  expect(locales).toEqual(["/locales/ja.js"]);
  // Back to "Automatic" (Arabic, already loaded): nothing new is fetched.
  await page.click('#languageList [data-lang="auto"]');
  await expect(page.locator("html")).toHaveAttribute("lang", "ar");
  expect(locales).toEqual(["/locales/ja.js"]);
  expect(warnings).toEqual([]);
  await context.close();
});

test("offline, a language never used before still switches, from the service worker's precache", async ({ browser }) => {
  const { context, page, locales } = await newDevice(browser, { languages: ["de-DE"], serviceWorkers: "allow" });
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise((resolve) => navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true }));
    }
  });
  expect(locales).not.toContain("/locales/ko.js");
  await context.setOffline(true);
  await openPicker(page);
  await page.click('#languageList [data-lang="ko"]');
  await expect(page.locator("html")).toHaveAttribute("lang", "ko");
  await expect(page.locator("#todayBtn")).toHaveText(dict("ko")["nav.today"]);
  expect(await page.evaluate(() => localStorage.getItem("kk.lang"))).toBe("ko");
  await context.close();
});

test("a dictionary that can't be loaded changes nothing: language, stored choice and screen stay, no alert", async ({ browser }) => {
  const { context, page, warnings } = await newDevice(browser, { languages: ["de-DE"] });
  await page.route("**/locales/fr.js", (route) => route.abort());
  await openPicker(page);
  const ok = await page.evaluate(() => I18n.setLanguage("fr"));
  expect(ok).toBe(false);
  const failed = page.waitForEvent("requestfailed", (r) => r.url().endsWith("/locales/fr.js"));
  await page.click('#languageList [data-lang="fr"]');
  // The pick's load attempt failed and its error handler (which removes the
  // script tag) ran; then let the promise chain settle before judging.
  await failed;
  await expect(page.locator('script[src="locales/fr.js"]')).toHaveCount(0);
  await afterPageTimers(page, 0);
  await expect(page.locator("html")).toHaveAttribute("lang", "de");
  await expect(page.locator("#todayBtn")).toHaveText(dict("de")["nav.today"]);
  await expect(page.locator('#languageList [data-lang="auto"]')).toHaveAttribute("aria-checked", "true");
  expect(await page.evaluate(() => localStorage.getItem("kk.lang"))).toBeNull();
  expect(await page.evaluate(() => [...document.querySelectorAll("dialog[open]")].map((d) => d.id))).toEqual(["settingsDialog", "languageDialog"]);
  // Once it can be loaded again, the same pick works.
  await page.unroute("**/locales/fr.js");
  await page.click('#languageList [data-lang="fr"]');
  await expect(page.locator("html")).toHaveAttribute("lang", "fr");
  expect(warnings.filter((w) => !w.startsWith("Failed to load resource"))).toEqual([]);
  await context.close();
});

test("only the last of several quick picks is applied", async ({ browser }) => {
  const { context, page } = await newDevice(browser, { languages: ["de-DE"] });
  const results = await page.evaluate(() => Promise.all([I18n.setLanguage("hi"), I18n.setLanguage("tr"), I18n.setLanguage("it")]));
  expect(results).toEqual([false, false, true]);
  await expect(page.locator("html")).toHaveAttribute("lang", "it");
  expect(await page.evaluate(() => [I18n.lang(), localStorage.getItem("kk.lang")])).toEqual(["it", "it"]);
  await context.close();
});
