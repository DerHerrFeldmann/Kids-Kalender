// Turning on "Erinnerung vor dem Wechsel" on a device that still holds a push
// subscription made with an earlier VAPID key: pushManager.subscribe() with
// the current key throws InvalidStateError. The old subscription has to be
// replaced, and a failure has to name the step that failed (the browser's
// subscription or the backend) instead of one generic text for both.
const { test, expect } = require("@playwright/test");

test.use({ serviceWorkers: "block" });

async function open(page) {
  await page.goto("/index.html");
  await page.waitForSelector("#dayGrid .day-cell");
}

// Fakes the browser push stack and the backend, runs enablePushNotifications()
// and reports what happened.
function enableWith(page, { existing = null, storedId = null, subscribeFails = false, apiFails = false, apiStatus = null, hideFirst = false } = {}) {
  return page.evaluate(
    async ({ existing, storedId, subscribeFails, apiFails, apiStatus, hideFirst }) => {
      const log = { calls: [], infos: [], errors: 0 };
      const keyOf = (bytes) => Array.from(bytes).join(",");
      let current = null;
      const makeSub = (key) => {
        const sub = {
          key,
          async unsubscribe() {
            log.calls.push(`unsubscribe:${key === existing ? "old" : "new"}`);
            if (current === sub) current = null;
            return true;
          },
          toJSON: () => ({ endpoint: "https://push.example/x", keys: { p256dh: "p", auth: "a" } }),
        };
        return sub;
      };
      if (existing) current = makeSub(existing);
      const pushManager = {
        // hideFirst: the first lookup misses the stale subscription.
        getSubscription: async () => (hideFirst ? ((hideFirst = false), null) : current),
        async subscribe({ applicationServerKey }) {
          const key = keyOf(applicationServerKey);
          log.calls.push("subscribe");
          if (subscribeFails) throw new DOMException("denied", "NotAllowedError");
          if (current && current.key !== key) throw new DOMException("different key", "InvalidStateError");
          if (!current) current = makeSub(key);
          return current;
        },
      };
      Object.defineProperty(navigator, "serviceWorker", {
        configurable: true,
        value: { ready: Promise.resolve({ pushManager }) },
      });
      window.Notification = { requestPermission: async () => "granted" };
      notificationsBlocker = () => "";
      syncEngine.isEnabled = () => true;
      syncEngine.role = () => "read";
      syncEngine.isReadOnly = () => syncEngine.isEnabled() && syncEngine.role() === "read";
      syncEngine.api = async (method, path, body) => {
        log.calls.push(`${method} ${path}${body && body.id ? ` ${body.id}` : ""}`);
        if (apiFails && path === "/api/push/subscribe") throw Object.assign(new Error("failed"), { status: apiStatus });
        return { id: "new-id" };
      };
      askInfo = async ({ text }) => log.infos.push(text);
      const origError = console.error;
      console.error = () => log.errors++;
      if (storedId) localStorage.setItem(PUSH_SUBSCRIPTION_ID_KEY, storedId);
      try {
        await enablePushNotifications();
      } finally {
        console.error = origError;
      }
      return {
        ...log,
        enabled: localStorage.getItem(PUSH_ENABLED_KEY) === "1",
        storedId: localStorage.getItem(PUSH_SUBSCRIPTION_ID_KEY),
        toggle: document.getElementById("notificationsBtn").checked,
        leftover: current ? (current.key === existing ? "old" : "new") : null,
      };
    },
    { existing, storedId, subscribeFails, apiFails, apiStatus, hideFirst }
  );
}

test("happy path: subscribes once and registers it with the backend", async ({ page }) => {
  await open(page);
  const r = await enableWith(page);
  expect(r.calls).toEqual(["subscribe", "POST /api/push/subscribe"]);
  expect(r.infos).toEqual([]);
  expect(r).toMatchObject({ enabled: true, storedId: "new-id", toggle: true, leftover: "new" });
});

test("a subscription made with an old key is replaced and enabling succeeds", async ({ page }) => {
  await open(page);
  const r = await enableWith(page, { existing: "OLD-KEY", storedId: "old-id" });
  expect(r.calls).toEqual(["unsubscribe:old", "POST /api/push/unsubscribe old-id", "subscribe", "POST /api/push/subscribe"]);
  expect(r.infos).toEqual([]);
  expect(r).toMatchObject({ enabled: true, storedId: "new-id", toggle: true, leftover: "new" });
});

test("subscribe() still saying InvalidStateError is retried once after dropping the old one", async ({ page }) => {
  await open(page);
  const r = await enableWith(page, { existing: "OLD-KEY", hideFirst: true });
  expect(r.calls).toEqual(["subscribe", "unsubscribe:old", "subscribe", "POST /api/push/subscribe"]);
  expect(r.infos).toEqual([]);
  expect(r).toMatchObject({ enabled: true, toggle: true, leftover: "new" });
});

test("a failing browser subscription says so and logs the error", async ({ page }) => {
  await open(page);
  const r = await enableWith(page, { subscribeFails: true });
  expect(r.infos).toEqual(["Mitteilungen konnten auf diesem iPhone nicht eingerichtet werden."]);
  expect(r.errors).toBeGreaterThan(0);
  expect(r).toMatchObject({ enabled: false, toggle: false });
  expect(r.calls).not.toContain("POST /api/push/subscribe");
});

test("an unreachable backend says so, leaves the toggle off and no subscription behind", async ({ page }) => {
  await open(page);
  const r = await enableWith(page, { apiFails: true });
  expect(r.infos).toEqual(["Der Server war nicht erreichbar. Versuch es später noch mal."]);
  expect(r.errors).toBeGreaterThan(0);
  expect(r).toMatchObject({ enabled: false, storedId: null, toggle: false, leftover: null });
  expect(r.calls).toEqual(["subscribe", "POST /api/push/subscribe", "unsubscribe:new"]);
});

test("a calendar that already has the most reminder devices (413) says so instead of 'server unreachable'", async ({ page }) => {
  await open(page);
  const r = await enableWith(page, { apiFails: true, apiStatus: 413 });
  expect(r.infos).toEqual(["Für diesen Kalender bekommen schon zu viele Geräte Erinnerungen."]);
  expect(r).toMatchObject({ enabled: false, toggle: false, leftover: null });
});
