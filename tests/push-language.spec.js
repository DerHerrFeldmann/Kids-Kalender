// Push notifications are written by the server, in the language the device's
// user chose in the app: subscribing sends that language, and switching the
// app language later tells the server (POST /api/push/language) -- but only
// when reminders are on, and only when the effective language changed.
const { test, expect } = require("@playwright/test");

test.use({ serviceWorkers: "block" });

async function open(page) {
  await page.goto("/index.html");
  await page.waitForSelector("#dayGrid .day-cell");
}

// Records backend calls instead of making them.
function fakeBackend(page, { languageFails = false } = {}) {
  return page.evaluate((languageFails) => {
    window.__calls = [];
    syncEngine.isEnabled = () => true;
    syncEngine.role = () => "read";
    syncEngine.api = async (method, path, body) => {
      window.__calls.push({ path, body });
      if (languageFails && path === "/api/push/language") throw new Error("offline");
      return path === "/api/push/subscribe" ? { id: "sub-id" } : { ok: true };
    };
  }, languageFails);
}

const calls = (page) => page.evaluate(() => window.__calls);

test("subscribing sends the app language", async ({ page }) => {
  await open(page);
  await fakeBackend(page);
  await page.evaluate(async () => {
    await I18n.setLanguage("fr");
    const sub = { unsubscribe: async () => true, toJSON: () => ({ endpoint: "https://push.example/x", keys: { p256dh: "p", auth: "a" } }) };
    let current = null;
    const pushManager = { getSubscription: async () => current, subscribe: async () => (current = sub) };
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: { ready: Promise.resolve({ pushManager }) } });
    window.Notification = { requestPermission: async () => "granted" };
    notificationsBlocker = () => "";
    await enablePushNotifications();
  });
  const subscribe = (await calls(page)).find((c) => c.path === "/api/push/subscribe");
  expect(subscribe.body.lang).toBe("fr");
  expect(subscribe.body.subscription.endpoint).toBe("https://push.example/x");
  // The server already has French: switching to French again sends nothing.
  await page.evaluate(() => I18n.setLanguage("fr"));
  expect((await calls(page)).map((c) => c.path)).toEqual(["/api/push/subscribe"]);
});

test("changing the language with reminders on tells the server, with the stored id", async ({ page }) => {
  await open(page);
  await fakeBackend(page);
  await page.evaluate(() => {
    localStorage.setItem(PUSH_ENABLED_KEY, "1");
    localStorage.setItem(PUSH_SUBSCRIPTION_ID_KEY, "stored-id");
    localStorage.setItem(PUSH_LANG_KEY, "de");
    I18n.setLanguage("ja");
  });
  await expect.poll(() => calls(page)).toEqual([{ path: "/api/push/language", body: { id: "stored-id", lang: "ja" } }]);
  // Same effective language: "Automatic" on a German device after German.
  await page.evaluate(() => {
    I18n.setLanguage("de");
    I18n.setLanguage("auto");
  });
  await expect.poll(async () => (await calls(page)).map((c) => c.body.lang)).toEqual(["ja", "de"]);
});

test("changing the language with reminders off sends nothing", async ({ page }) => {
  await open(page);
  await fakeBackend(page);
  // setLanguage resolves once the language (and its listeners) applied.
  await page.evaluate(async () => {
    localStorage.setItem(PUSH_SUBSCRIPTION_ID_KEY, "stored-id");
    await I18n.setLanguage("es");
  });
  await expect(page.locator("html")).toHaveAttribute("lang", "es");
  expect(await calls(page)).toEqual([]);
});

test("a failed language update is silent and retried at the next app start", async ({ page }) => {
  await open(page);
  await fakeBackend(page, { languageFails: true });
  await page.evaluate(() => {
    localStorage.setItem(PUSH_ENABLED_KEY, "1");
    localStorage.setItem(PUSH_SUBSCRIPTION_ID_KEY, "stored-id");
    localStorage.setItem(PUSH_LANG_KEY, "de");
    I18n.setLanguage("ko");
  });
  await expect.poll(() => page.evaluate(() => localStorage.getItem(PUSH_LANG_KEY))).toBeNull();
  expect(await page.evaluate(() => document.querySelectorAll("dialog[open]").length)).toBe(0);
});

test("an install that enabled reminders before languages existed sends its language once at start", async ({ page }) => {
  await page.addInitScript(() => {
    if (sessionStorage.getItem("seeded")) return;
    sessionStorage.setItem("seeded", "1");
    localStorage.setItem("kk.sync", JSON.stringify({ key: "k".repeat(43), role: "read" }));
    localStorage.setItem("kk.push.enabled.v2", "1");
    localStorage.setItem("kk.push.subscriptionId.v2", "old-id");
    localStorage.setItem("kk.lang", "it");
  });
  const seen = [];
  // No real backend: every API call is answered here.
  await page.route("**/api/**", async (route) => {
    const url = route.request().url();
    if (url.endsWith("/api/push/language")) seen.push(route.request().postDataJSON());
    const body = url.includes("/api/changes") ? { role: "read", rev: 0, items: [] } : { ok: true };
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  await open(page);
  await expect.poll(() => seen).toEqual([{ id: "old-id", lang: "it" }]);
  expect(await page.evaluate(() => localStorage.getItem(PUSH_LANG_KEY))).toBe("it");
  // Known now: the next start sends nothing.
  // The start-up sync's request follows the language update in init(), and
  // routes are answered in order: once it is answered, a language request
  // would have been seen.
  const synced = page.waitForResponse((r) => r.url().includes("/api/changes"));
  await page.reload();
  await page.waitForSelector("#dayGrid .day-cell");
  await synced;
  expect(seen).toHaveLength(1);
});
