// Opening the kids link must never leave the user guessing which access this
// device has: a kid's phone is read-only and says so, and a parent's device
// answers the kids link with an explanation instead of silence.
const { test, expect } = require("@playwright/test");

const { API_BASE: API } = require("./support/env");

async function newDevice(browser, url = "/") {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: "block" });
  await context.addInitScript((api) => {
    window.KK_API_BASE = api;
    navigator.share = async (data) => {
      window.__shared = data;
    };
  }, API);
  const page = await context.newPage();
  page.on("dialog", (dialog) => dialog.dismiss());
  await page.goto(url, { waitUntil: "load" });
  await page.waitForFunction(() => document.getElementById("dayGrid").children.length > 0);
  return { context, page };
}

async function parentWithKidsLink(browser) {
  const parent = await newDevice(browser);
  await parent.page.click("#settingsBtn");
  await parent.page.click("#syncCreateBtn");
  await expect(parent.page.locator("#syncParentActions")).toBeVisible();
  await parent.page.waitForFunction(() => syncEngine.status().state === "idle" && syncEngine.lastSyncAt());
  const kidsLink = await parent.page.evaluate(() => KKSync.buildLink(location.origin + "/", { key: syncEngine.readKey() }));
  return { parent, kidsLink };
}

// The access line is now the "Rolle" value row of the settings sheet.
test("a kid's device is read-only and shows 'Rolle: Kind'; a parent opening the kids link is told why nothing changes", async ({
  browser,
}) => {
  const { parent, kidsLink } = await parentWithKidsLink(browser);
  await expect(parent.page.locator("#syncAccess .row-label")).toHaveText("Rolle");
  await expect(parent.page.locator("#syncAccess .row-value")).toHaveText("Elternteil");

  const kid = await newDevice(browser, kidsLink);
  await kid.page.waitForFunction(() => syncEngine.role() === "read");
  const empty = await kid.page.locator(".day-cell:not(.outside)").nth(12).getAttribute("data-date");
  await kid.page.locator(`.day-cell[data-date="${empty}"]`).click({ force: true });
  expect(await kid.page.evaluate((d) => state.entries[d] ?? null, empty)).toBeNull();
  await expect(kid.page.locator("#readOnlyNote")).toContainText("Nur ansehen");
  await kid.page.click("#settingsBtn");
  await expect(kid.page.locator("#syncParentActions")).toBeHidden();
  await expect(kid.page.locator("#syncKeyActions")).toBeHidden();
  await expect(kid.page.locator("#syncAccess .row-value")).toHaveText("Kind (nur ansehen)");

  await parent.page.keyboard.press("Escape");
  const hash = new URL(kidsLink).hash;
  await parent.page.evaluate((h) => (location.hash = h), hash);
  await expect(parent.page.locator("#settingsDialog")).toHaveJSProperty("open", true);
  await expect(parent.page.locator("#syncStatus")).toHaveText(/Dieses Gerät ist schon als Elternteil verbunden – der Kinder-Link ändert hier nichts\./);
  await expect(parent.page.locator("#syncAccess .row-value")).toHaveText("Elternteil");
  expect(await parent.page.evaluate(() => syncEngine.role())).not.toBe("read");

  // The parent link on the same device: plain "already connected".
  await parent.page.keyboard.press("Escape");
  const parentHash = await parent.page.evaluate(() => "#k=" + syncEngine.key());
  await parent.page.evaluate((h) => (location.hash = h), parentHash);
  await expect(parent.page.locator("#syncStatus")).toHaveText("Dieses Gerät ist bereits mit diesem Kalender verbunden.");

  await parent.context.close();
  await kid.context.close();
});

test("the access line is hidden without an online calendar", async ({ browser }) => {
  const { context, page } = await newDevice(browser);
  await page.click("#settingsBtn");
  await expect(page.locator("#syncAccess")).toBeHidden();
  await context.close();
});
