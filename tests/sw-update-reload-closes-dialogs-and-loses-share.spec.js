// A service-worker takeover reloads the page. That must not happen on the
// first install, nor while a dialog is open (nor right after it closes), and a #share= import must survive
// until its dialog is answered.
const { test, expect } = require("@playwright/test");
const { closeDialogAndSettle } = require("./support/dialogs");

test.use({ serviceWorkers: "block" });

async function openApp(page, { hadController, hash = "" }) {
  await page.addInitScript((had) => {
    sessionStorage.loads = Number(sessionStorage.loads || 0) + 1;
    if (had) Object.defineProperty(navigator.serviceWorker, "controller", { get: () => ({}) });
    // The Navigation API fires "navigate" synchronously when location.reload()
    // is called, so "no reload" can be checked at once instead of waiting.
    window.__navigations = 0;
    navigation.addEventListener("navigate", () => window.__navigations++);
  }, hadController);
  await page.goto(`/index.html${hash}`);
  await page.waitForSelector("#dayGrid .day-cell");
}

const takeover = (page) => page.evaluate(() => navigator.serviceWorker.dispatchEvent(new Event("controllerchange")));
const loads = (page) => page.evaluate(() => Number(sessionStorage.loads));
const reloadsStarted = (page) => page.evaluate(() => window.__navigations);
const reloaded = (page) => page.waitForFunction(() => Number(sessionStorage.loads) === 2, null, { timeout: 2000 });

test("first install (no controller at start) does not reload", async ({ page }) => {
  await openApp(page, { hadController: false });
  await takeover(page);
  expect(await reloadsStarted(page)).toBe(0);
  expect(await loads(page)).toBe(1);
});

test("an update takeover reloads when no dialog is open", async ({ page }) => {
  await openApp(page, { hadController: true });
  await takeover(page);
  await reloaded(page);
});

// Closing the dialog starts async work (share sheet, conflict retry, join),
// so the reload waits until the page is backgrounded instead.
test("an update takeover with a dialog open reloads only once the page is hidden", async ({ page }) => {
  await openApp(page, { hadController: true });
  await page.click("#settingsBtn");
  await takeover(page);
  expect(await reloadsStarted(page)).toBe(0);
  expect(await loads(page)).toBe(1);
  await expect(page.locator("#settingsDialog")).toHaveJSProperty("open", true);
  await closeDialogAndSettle(page, "#settingsDialog", () => page.keyboard.press("Escape"));
  expect(await reloadsStarted(page)).toBe(0);
  expect(await loads(page)).toBe(1);
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { get: () => "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await reloaded(page);
});

test("the #share= hash stays until the import dialog is answered", async ({ page }) => {
  const payload = Buffer.from(JSON.stringify({ y: 2026, m: 8, entries: { "2026-08-05": "p1" } })).toString("base64url");
  await openApp(page, { hadController: false, hash: `#share=${payload}` });
  await expect(page.locator("#importDialog")).toHaveJSProperty("open", true);
  expect(await page.evaluate(() => location.hash)).toContain("#share=");
  await page.click('#importDialog button[value="decline"]');
  await expect.poll(() => page.evaluate(() => location.hash)).toBe("");
});
