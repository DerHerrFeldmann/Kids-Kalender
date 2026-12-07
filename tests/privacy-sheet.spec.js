// Einstellungen → Datenschutz: a read-only sheet (like the language picker)
// saying plainly what the online calendar stores, where, who can see it and
// how it gets deleted.
const fs = require("fs");
const path = require("path");
const { test, expect } = require("@playwright/test");

const { API_BASE: API } = require("./support/env");
const ROOT = path.join(__dirname, "..");

test.use({ serviceWorkers: "block", viewport: { width: 390, height: 844 } });

async function newDevice(browser, { locale = "de-DE" } = {}) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: "block", locale });
  await context.addInitScript((api) => {
    window.KK_API_BASE = api;
    navigator.share = async () => {};
  }, API);
  const page = await context.newPage();
  await page.goto("/index.html", { waitUntil: "load" });
  await page.waitForFunction(() => document.getElementById("dayGrid").children.length > 0);
  return { context, page };
}

async function openPrivacy(page) {
  await page.click("#settingsBtn");
  await page.waitForSelector("#settingsDialog[open]");
  await page.click("#privacyBtn");
  await page.waitForSelector("#privacyDialog[open]");
}

const rows = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll("#privacyDialog .group")].map((g) => ({
      header: g.querySelector(".group-header")?.textContent ?? null,
      rows: [...g.querySelectorAll(".row")].map((r) => r.textContent),
    }))
  );

test("the Datenschutz row sits under Sprache, with a chevron, and opens a sheet over Einstellungen", { tag: "@ios" }, async ({ browser }) => {
  const { context, page } = await newDevice(browser);
  await page.click("#settingsBtn");
  const row = page.locator("#privacyBtn");
  await expect(row).toHaveText("Datenschutz");
  await expect(row.locator(".row-chevron")).toBeVisible();
  await expect(row).toHaveAttribute("aria-haspopup", "dialog");
  expect(await row.evaluate((b) => b.closest(".group").id)).toBe("languageGroup");
  await row.click();
  await expect(page.locator("#privacyDialogTitle")).toHaveText("Datenschutz");
  await expect(page.locator("#privacyDoneBtn")).toHaveText("Fertig");
  // Fertig closes it and Einstellungen is still there.
  await page.click("#privacyDoneBtn");
  await expect(page.locator("#privacyDialog")).toHaveJSProperty("open", false);
  await expect(page.locator("#settingsDialog")).toHaveJSProperty("open", true);
  await context.close();
});

test("without an online calendar: says everything stays on this iPhone, then what a shared one stores", async ({ browser }) => {
  const { context, page } = await newDevice(browser);
  await openPrivacy(page);
  expect(await rows(page)).toEqual([
    { header: null, rows: ["Ohne gemeinsamen Kalender bleibt alles auf diesem iPhone, nichts wird gesendet. Mit einem gilt:"] },
    {
      header: "Was online liegt",
      rows: [
        "Die Tage, Notizen, beide Namen und Farben. Mit Erinnerung zusätzlich die Push-Adresse und Sprache dieses Geräts.",
        "Bei Cloudflare, Datenstandort Westeuropa.",
        "Beim Einrichten eines Kalenders: ein gesalzener Hash der IP-Adresse gegen Missbrauch, nach 2 Tagen gelöscht.",
      ],
    },
    {
      header: "Wer es sehen kann",
      rows: [
        "Alle mit einem Link: Der Kinder-Link kann nur ansehen, der Eltern-Link auch bearbeiten.",
        "Nicht Ende-zu-Ende-verschlüsselt.",
        "Keine Konten, kein Tracking, keine Analyse.",
      ],
    },
    {
      header: "Löschen",
      rows: [
        "Nach 400 Tagen ohne Nutzung automatisch gelöscht.",
        "Sofort löschen: Ein Elternteil tippt auf Einstellungen → Gemeinsamen Kalender löschen.",
      ],
    },
  ]);
  // Read-only: nothing in it to tap but Fertig.
  expect(await page.locator("#privacyDialog button, #privacyDialog input").count()).toBe(1);
  await context.close();
});

test("with an online calendar the first line says so", async ({ browser }) => {
  const { context, page } = await newDevice(browser);
  await page.click("#settingsBtn");
  await page.click("#syncCreateBtn");
  await page.waitForFunction(() => syncEngine.isEnabled());
  await page.click("#privacyBtn");
  await expect(page.locator("#privacyStatus")).toHaveText("Dieses iPhone nutzt einen gemeinsamen Kalender. Dafür gilt:");
  await context.close();
});

test("the expiry shown is the server's CALENDAR_EXPIRE_DAYS", async ({ browser }) => {
  const server = fs.readFileSync(path.join(ROOT, "server/src/calendars.js"), "utf8");
  const days = Number(/export const CALENDAR_EXPIRE_DAYS = (\d+);/.exec(server)[1]);
  const { context, page } = await newDevice(browser);
  expect(await page.evaluate(() => CALENDAR_EXPIRE_DAYS)).toBe(days);
  await context.close();
});

test("the server only stores the IP throttle the sheet mentions (2 days)", () => {
  const limits = fs.readFileSync(path.join(ROOT, "server/src/limits.js"), "utf8");
  expect(limits).toMatch(/export const THROTTLE_RETENTION_DAYS = 2;/);
});

test("every language: all lines translated, no raw keys; the expiry uses the plural form", async ({ browser }) => {
  const { context, page } = await newDevice(browser);
  const codes = await page.evaluate(() => I18n.languages.map((l) => l.code));
  for (const code of codes) {
    await page.evaluate((c) => I18n.setLanguage(c), code);
    const texts = await page.evaluate(() => {
      updatePrivacyUi();
      return [...document.querySelectorAll("#privacyDialog h2, #privacyDialog h3, #privacyDialog .row, #privacyDoneBtn")].map(
        (e) => e.textContent
      );
    });
    expect(texts.length, code).toBe(14);
    for (const text of texts) {
      expect(text.trim(), `${code}: empty`).not.toBe("");
      expect(text, `${code}: raw key`).not.toMatch(/^(privacy|settings|nav)\.[\w.]+$/);
    }
    const expire = await page.locator("#privacyExpire").textContent();
    expect(expire, code).toMatch(/400|٤٠٠/);
  }
  await context.close();
});

test("Arabic: the sheet reads right-to-left", { tag: "@ios" }, async ({ browser }) => {
  const { context, page } = await newDevice(browser, { locale: "ar" });
  await openPrivacy(page);
  expect(await page.evaluate(() => document.documentElement.dir)).toBe("rtl");
  const r = await page.evaluate(() => {
    const row = document.querySelector("#privacyDialog .info-row");
    return { align: getComputedStyle(row).textAlign, direction: getComputedStyle(row).direction };
  });
  expect(r.direction).toBe("rtl");
  expect(["start", "right"]).toContain(r.align);
  await context.close();
});
