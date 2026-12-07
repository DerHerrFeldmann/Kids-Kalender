// Einstellungen → "Eltern-Link zurücksetzen…" and "Gemeinsamen Kalender
// löschen…", end to end against the real worker: separate browser contexts
// play the two parents' phones and a child's phone.
const { test, expect } = require("@playwright/test");

const { API_BASE: API } = require("./support/env");

test.use({ serviceWorkers: "block" });

async function newDevice(browser, { url = "/" } = {}) {
  // Reduced motion: no sheet slide-up still running while a test measures or taps.
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: "block", reducedMotion: "reduce" });
  await context.addInitScript((api) => {
    window.KK_API_BASE = api;
    navigator.share = async (data) => {
      window.__shared = data;
    };
  }, API);
  const page = await context.newPage();
  page.on("pageerror", (err) => console.log(`[pageerror] ${err.message}`));
  await page.goto(url, { waitUntil: "load" });
  await page.waitForFunction(() => document.getElementById("dayGrid").children.length > 0);
  return { context, page };
}

async function openSettings(page) {
  if (!(await page.locator("#settingsDialog").evaluate((d) => d.open))) await page.click("#settingsBtn");
}

async function createOnlineCalendar(page) {
  await openSettings(page);
  await page.click("#syncCreateBtn");
  await expect(page.locator("#syncParentActions")).toBeVisible();
  await page.waitForFunction(() => syncEngine.status().state === "idle" && syncEngine.lastSyncAt());
}

async function shareLink(page, kind) {
  await openSettings(page);
  await page.evaluate(() => (window.__shared = null));
  await page.click(kind === "kids" ? "#shareKidsLinkBtn" : "#shareParentLinkBtn");
  await page.waitForFunction(() => window.__shared);
  return page.evaluate(() => window.__shared.url);
}

async function currentMonthDate(page, index = 8) {
  return page.locator(".day-cell:not(.outside)").nth(index).getAttribute("data-date");
}

async function tapDay(page, date) {
  await page.locator(`.day-cell[data-date="${date}"]`).click({ force: true });
}

// Escape closes the sheet; wait until it is really gone before tapping the
// grid behind it (the taps use force: true, so they wouldn't wait on their own).
async function closeSheet(page) {
  await page.keyboard.press("Escape");
  await expect(page.locator("dialog[open]")).toHaveCount(0);
}

const entry = (page, date) => page.evaluate((d) => state.entries[d] ?? null, date);
const syncNow = (page) => page.evaluate(() => syncEngine.sync());

async function answer(page, value) {
  await page.waitForSelector("#confirmDialog[open]");
  await page.click(`#confirmDialog button[value="${value}"]`);
  await page.waitForSelector("#confirmDialog:not([open])", { state: "attached" });
}

/** Parent A with a calendar and one painted day, parent B joined with A's link. */
async function twoParents(browser) {
  const a = await newDevice(browser);
  const date = await currentMonthDate(a.page);
  await tapDay(a.page, date);
  await createOnlineCalendar(a.page);
  const link = await shareLink(a.page, "parent");
  const b = await newDevice(browser, { url: link });
  await b.page.waitForFunction(() => syncEngine.lastSyncAt());
  return { a, b, date, oldLink: link };
}

async function resetParentLink(page) {
  await openSettings(page);
  await page.evaluate(() => (window.__shared = null));
  await page.click("#rotateParentLinkBtn");
  await page.waitForSelector("#confirmDialog[open]");
}

test.describe("Eltern-Link zurücksetzen", () => {
  test("the row sits with the Kinder-Link row, parents only", async ({ browser }) => {
    const { a, b } = await twoParents(browser);
    await openSettings(a.page);
    await expect(a.page.locator("#syncKeyActions .row")).toHaveText(["Kinder-Link zurücksetzen…", "Eltern-Link zurücksetzen…"]);
    const kid = await newDevice(browser, { url: await shareLink(a.page, "kids") });
    await kid.page.waitForFunction(() => syncEngine.role() === "read");
    await openSettings(kid.page);
    await expect(kid.page.locator("#rotateParentLinkBtn")).toBeHidden();
    for (const d of [a, b, kid]) await d.context.close();
  });

  test("asks first, saying it locks out the other parent's phone too; declining changes nothing", async ({ browser }) => {
    const { a, b } = await twoParents(browser);
    const before = await a.page.evaluate(() => syncEngine.key());
    await resetParentLink(a.page);
    await expect(a.page.locator("#confirmDialogTitle")).toHaveText("Eltern-Link zurücksetzen?");
    await expect(a.page.locator("#confirmDialogText")).toHaveText(
      "Der bisherige Eltern-Link funktioniert danach für niemanden mehr – auch nicht auf dem Handy des anderen Elternteils. Dieses iPhone bleibt verbunden; schick den neuen Link danach dem anderen Elternteil."
    );
    // Destructive: the accept button is red, Abbrechen the bold default.
    await expect(a.page.locator("#confirmAcceptBtn")).toHaveClass(/danger/);
    await answer(a.page, "decline");
    expect(await a.page.evaluate(() => syncEngine.key())).toBe(before);
    await syncNow(b.page);
    expect(await b.page.evaluate(() => syncEngine.status().state)).toBe("idle");
    await a.context.close();
    await b.context.close();
  });

  test("whole flow: A resets and sends the new link, B is locked out with a clear message, B opens the new link and works again", async ({ browser }) => {
    const { a, b, date, oldLink } = await twoParents(browser);
    const readKey = await a.page.evaluate(() => syncEngine.readKey());
    const oldKey = await a.page.evaluate(() => syncEngine.key());

    // A: reset → the share sheet opens right away with the new parent link.
    await resetParentLink(a.page);
    await answer(a.page, "accept");
    await a.page.waitForFunction(() => window.__shared);
    const shared = await a.page.evaluate(() => window.__shared);
    expect(shared.title).toBe("Apartogether – Kalender bearbeiten");
    const newLink = shared.url;
    const params = new URLSearchParams(new URL(newLink).hash.slice(1));
    expect(params.get("k")).not.toBe(oldKey);
    expect(params.get("r")).toBe(readKey); // the children's link is unchanged
    await expect(a.page.locator("#syncStatus")).toHaveText(
      "Neuer Eltern-Link erzeugt. Schick ihn dem anderen Elternteil – der alte funktioniert nicht mehr."
    );
    // A keeps working, with the new key persisted.
    expect(await a.page.evaluate(() => JSON.parse(localStorage.getItem("kk.sync")).key)).toBe(params.get("k"));
    await closeSheet(a.page);
    const date2 = await currentMonthDate(a.page, 10);
    await tapDay(a.page, date2);
    await syncNow(a.page);
    expect(await a.page.evaluate(() => syncEngine.status().state)).toBe("idle");

    // B: the old key is refused → a message that says what to do.
    await syncNow(b.page);
    const parentMessage =
      "Dieser Link gilt nicht mehr: Er wurde zurückgesetzt oder der gemeinsame Kalender gelöscht. Öffne den neuen Link vom anderen Elternteil.";
    await expect(b.page.locator("#readOnlyNote")).toHaveText(parentMessage);
    await openSettings(b.page);
    await expect(b.page.locator("#syncStatus")).toHaveText(parentMessage);

    // B opens the old link again: invalid, not "already connected".
    await b.page.goto("about:blank");
    await b.page.goto(oldLink, { waitUntil: "load" });
    await expect(b.page.locator("#infoDialog")).toHaveJSProperty("open", true);
    await expect(b.page.locator("#infoDialogTitle")).toHaveText("Link ungültig");
    await b.page.click("#infoDialog button");

    // B opens the new link (fresh app start): an accurate re-join question.
    await b.page.goto("about:blank");
    await b.page.goto(newLink, { waitUntil: "load" });
    await b.page.waitForSelector("#confirmDialog[open]");
    await expect(b.page.locator("#confirmDialogTitle")).toHaveText("Wieder verbinden?");
    await expect(b.page.locator("#confirmDialogText")).toContainText("noch nicht gesendete Änderungen gehen verloren");
    await answer(b.page, "accept");
    await b.page.waitForFunction(() => syncEngine.status().state === "idle" && !syncEngine.wasRejected());
    await expect.poll(() => entry(b.page, date2)).toBe("p1");
    expect(await entry(b.page, date)).toBe("p1");
    await expect(b.page.locator("#readOnlyNote")).toHaveText("");
    expect(await b.page.evaluate(() => syncEngine.role())).toBe("write");

    // B edits; A sees it.
    const date3 = await currentMonthDate(b.page, 12);
    await b.page.click("#p2Brush");
    await tapDay(b.page, date3);
    await syncNow(b.page);
    await syncNow(a.page);
    expect(await entry(a.page, date3)).toBe("p2");
    await a.context.close();
    await b.context.close();
  });

  test("a failed reset (offline) changes nothing and says so", async ({ browser }) => {
    const { a, b } = await twoParents(browser);
    const before = await a.page.evaluate(() => syncEngine.key());
    await a.page.route("**/api/keys/rotate", (route) => route.abort());
    await resetParentLink(a.page);
    await answer(a.page, "accept");
    await expect(a.page.locator("#syncStatus")).toHaveText(
      "Der Link konnte nicht zurückgesetzt werden. Versuch es später noch mal."
    );
    expect(await a.page.evaluate(() => syncEngine.key())).toBe(before);
    expect(await a.page.evaluate(() => window.__shared)).toBeNull();
    await a.context.close();
    await b.context.close();
  });

  test("lost response: the server switched but the phone never heard back -> after a restart it heals itself with the key it kept", async ({ browser }) => {
    const { a, b, date } = await twoParents(browser);
    const oldKey = await a.page.evaluate(() => syncEngine.key());
    let sentKey = null;
    // The rotate request reaches the real worker and is handled there; only
    // the answer is lost -- and the network stays gone afterwards.
    await a.page.route("**/api/keys/rotate", async (route) => {
      sentKey = JSON.parse(route.request().postData()).newKey;
      const handled = await route.fetch();
      expect(handled.status()).toBe(200);
      await a.page.route("**/api/**", (r) => r.abort());
      await route.abort();
    });
    await resetParentLink(a.page);
    await answer(a.page, "accept");
    await expect(a.page.locator("#syncStatus")).toHaveText(
      "Der Link konnte nicht zurückgesetzt werden. Versuch es später noch mal."
    );
    // The phone still holds the old key, plus the new one as pending.
    const stored = await a.page.evaluate(() => JSON.parse(localStorage.getItem("kk.sync")));
    expect(stored.key).toBe(oldKey);
    expect(stored.pendingWriteKey).toBe(sentKey);
    expect(sentKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // ...and the server really switched: the old key is refused.
    expect((await a.page.request.get(`${API}/api/changes?since=0`, { headers: { Authorization: `Bearer ${oldKey}` } })).status()).toBe(401);

    // App restart, network back: the pending key is tried and adopted.
    await a.page.unrouteAll({ behavior: "ignoreErrors" });
    await a.page.reload({ waitUntil: "load" });
    await a.page.waitForFunction(() => syncEngine.status().state === "idle" && !syncEngine.hasPendingKey());
    expect(await a.page.evaluate(() => syncEngine.key())).toBe(sentKey);
    await openSettings(a.page);
    await expect(a.page.locator("#syncStatus")).toHaveText(
      "Neuer Eltern-Link erzeugt. Schick ihn dem anderen Elternteil – der alte funktioniert nicht mehr."
    );
    await expect(a.page.locator("#readOnlyNote")).toHaveText("");

    // Syncing works with it: A edits, a phone joining with A's (new) parent link sees it.
    await closeSheet(a.page);
    const date2 = await currentMonthDate(a.page, 10);
    await tapDay(a.page, date2);
    await syncNow(a.page);
    expect(await a.page.evaluate(() => syncEngine.status().state)).toBe("idle");
    const newLink = await shareLink(a.page, "parent");
    expect(new URLSearchParams(new URL(newLink).hash.slice(1)).get("k")).toBe(sentKey);
    const c = await newDevice(browser, { url: newLink });
    await c.page.waitForFunction(() => syncEngine.lastSyncAt());
    expect(await entry(c.page, date2)).toBe("p1");
    expect(await entry(c.page, date)).toBe("p1");
    // B still has the old key: locked out, as with any reset.
    await syncNow(b.page);
    expect(await b.page.evaluate(() => syncEngine.status().state)).toBe("unauthorized");
    for (const d of [a, b, c]) await d.context.close();
  });

  test("a pending key the server never accepted is dropped on restart; the current key keeps working", async ({ browser }) => {
    const { a, b } = await twoParents(browser);
    const key = await a.page.evaluate(() => syncEngine.key());
    // E.g. the rotate request never left the phone before it was killed.
    const neverSent = "Q".repeat(43);
    await a.page.evaluate((k) => {
      const cfg = JSON.parse(localStorage.getItem("kk.sync"));
      localStorage.setItem("kk.sync", JSON.stringify({ ...cfg, pendingWriteKey: k }));
    }, neverSent);
    const probe = a.page.waitForRequest((r) => r.url().includes("/api/changes") && r.headers().authorization === `Bearer ${neverSent}`);
    await a.page.reload({ waitUntil: "load" });
    expect((await (await probe).response()).status()).toBe(401);
    await a.page.waitForFunction(() => syncEngine.status().state === "idle" && syncEngine.lastSyncAt() && !syncEngine.hasPendingKey());
    expect(await a.page.evaluate(() => syncEngine.key())).toBe(key);
    expect(await a.page.evaluate(() => JSON.parse(localStorage.getItem("kk.sync")).pendingWriteKey)).toBeNull();
    await openSettings(a.page);
    await expect(a.page.locator("#syncStatus")).not.toContainText("Neuer Eltern-Link");
    // Nobody got locked out.
    await syncNow(b.page);
    expect(await b.page.evaluate(() => syncEngine.status().state)).toBe("idle");
    await a.context.close();
    await b.context.close();
  });

  test("handovers for the reminders keep going out with the new key", async ({ browser }) => {
    const { a, b } = await twoParents(browser);
    await resetParentLink(a.page);
    await answer(a.page, "accept");
    await a.page.waitForFunction(() => window.__shared);
    const newKey = await a.page.evaluate(() => syncEngine.key());
    await a.page.evaluate(() => localStorage.setItem("kk.push.enabled.v2", "1"));
    const request = a.page.waitForRequest((r) => r.url() === `${API}/api/handovers`);
    await a.page.evaluate(() => syncPushHandoversDebounced());
    const sent = await request;
    expect(sent.headers().authorization).toBe(`Bearer ${newKey}`);
    expect((await sent.response()).status()).toBe(200);
    await a.context.close();
    await b.context.close();
  });
});

test.describe("Gemeinsamen Kalender löschen", () => {
  test("a red row above 'trennen', parents only", async ({ browser }) => {
    const { a, b } = await twoParents(browser);
    await openSettings(a.page);
    await expect(a.page.locator("#syncLeaveGroup .row")).toHaveText(["Gemeinsamen Kalender löschen…", "Auf diesem iPhone trennen"]);
    const kid = await newDevice(browser, { url: await shareLink(a.page, "kids") });
    await kid.page.waitForFunction(() => syncEngine.role() === "read");
    await openSettings(kid.page);
    await expect(kid.page.locator("#syncDeleteBtn")).toBeHidden();
    await expect(kid.page.locator("#syncLeaveBtn")).toBeVisible();
    for (const d of [a, b, kid]) await d.context.close();
  });

  test("an action sheet says what happens; declining keeps everything", async ({ browser }) => {
    const { a, b } = await twoParents(browser);
    await openSettings(a.page);
    await a.page.click("#syncDeleteBtn");
    await a.page.waitForSelector("#confirmDialog.action-sheet[open]");
    await expect(a.page.locator("#confirmDialogTitle")).toHaveText("Gemeinsamen Kalender löschen?");
    await expect(a.page.locator("#confirmDialogText")).toHaveText(
      "Er wird online für alle gelöscht: Kein Gerät gleicht mehr ab, und alle Links funktionieren nicht mehr. Die Einträge auf diesem iPhone bleiben."
    );
    await expect(a.page.locator("#confirmAcceptBtn")).toHaveText("Kalender löschen");
    await expect(a.page.locator("#confirmAcceptBtn")).toHaveClass(/danger/);
    await answer(a.page, "decline");
    expect(await a.page.evaluate(() => syncEngine.isEnabled())).toBe(true);
    await syncNow(b.page);
    expect(await b.page.evaluate(() => syncEngine.status().state)).toBe("idle");
    await a.context.close();
    await b.context.close();
  });

  test("deletes it online for everyone; this iPhone keeps its entries; other devices are told", async ({ browser }) => {
    const { a, b, date } = await twoParents(browser);
    const kid = await newDevice(browser, { url: await shareLink(a.page, "kids") });
    await kid.page.waitForFunction(() => syncEngine.lastSyncAt());
    await a.page.evaluate(() => {
      localStorage.setItem("kk.push.enabled.v2", "1");
      localStorage.setItem("kk.push.subscriptionId.v2", "some-id");
    });
    const deleteRequest = a.page.waitForRequest((r) => r.url() === `${API}/api/calendar/delete`);
    await openSettings(a.page);
    await a.page.click("#syncDeleteBtn");
    await answer(a.page, "accept");
    expect((await (await deleteRequest).response()).status()).toBe(200);

    await expect(a.page.locator("#syncCreateBtn")).toBeVisible();
    await expect(a.page.locator("#syncStatus")).toHaveText("Gemeinsamer Kalender gelöscht. Die Einträge bleiben auf diesem iPhone.");
    expect(await a.page.evaluate(() => localStorage.getItem("kk.sync"))).toBeNull();
    expect(await entry(a.page, date)).toBe("p1");
    // Reminders are off locally too (the server dropped the subscription).
    expect(await a.page.evaluate(() => [localStorage.getItem("kk.push.enabled.v2"), localStorage.getItem("kk.push.subscriptionId.v2")])).toEqual([null, null]);

    await syncNow(b.page);
    await expect(b.page.locator("#readOnlyNote")).toContainText("der gemeinsame Kalender gelöscht");
    await syncNow(kid.page);
    await expect(kid.page.locator("#readOnlyNote")).toHaveText(
      "Dieser Link gilt nicht mehr: Er wurde zurückgesetzt oder der Kalender gelöscht. Bitte bei den Eltern einen neuen Link holen."
    );
    expect(await entry(b.page, date)).toBe("p1");
    for (const d of [a, b, kid]) await d.context.close();
  });

  test("offline: an error alert, and nothing changes on this iPhone", async ({ browser }) => {
    const { a, b, date } = await twoParents(browser);
    const key = await a.page.evaluate(() => syncEngine.key());
    await a.page.route("**/api/calendar/delete", (route) => route.abort());
    await openSettings(a.page);
    await a.page.click("#syncDeleteBtn");
    await answer(a.page, "accept");
    await expect(a.page.locator("#infoDialog")).toHaveJSProperty("open", true);
    await expect(a.page.locator("#infoDialogTitle")).toHaveText("Nicht gelöscht");
    await expect(a.page.locator("#infoDialogText")).toHaveText(
      "Der gemeinsame Kalender konnte nicht gelöscht werden. Auf diesem iPhone hat sich nichts geändert. Versuch es später noch mal."
    );
    await a.page.click("#infoDialog button");
    expect(await a.page.evaluate(() => syncEngine.key())).toBe(key);
    expect(await entry(a.page, date)).toBe("p1");
    await expect(a.page.locator("#syncDeleteBtn")).toBeEnabled();
    await a.page.unroute("**/api/calendar/delete");
    await syncNow(b.page);
    expect(await b.page.evaluate(() => syncEngine.status().state)).toBe("idle");
    await a.context.close();
    await b.context.close();
  });
});

test.describe("API limits as the client sees them", () => {
  test("creating: 429 (too many from this network) shows an info alert with the reason", async ({ browser }) => {
    const { context, page } = await newDevice(browser);
    await page.route("**/api/calendars", (route) =>
      route.fulfill({ status: 429, headers: { "Retry-After": "1200", "Access-Control-Allow-Origin": "*" }, contentType: "application/json", body: '{"error":"too_many_calendars"}' })
    );
    await openSettings(page);
    await page.click("#syncCreateBtn");
    await expect(page.locator("#infoDialog")).toHaveJSProperty("open", true);
    await expect(page.locator("#infoDialogTitle")).toHaveText("Nicht eingerichtet");
    await expect(page.locator("#infoDialogText")).toHaveText(
      "Aus diesem Netz wurden gerade zu viele Kalender eingerichtet. Versuch es in einer Stunde noch mal."
    );
    await page.click("#infoDialog button");
    expect(await page.evaluate(() => syncEngine.isEnabled())).toBe(false);
    await expect(page.locator("#syncCreateBtn")).toBeEnabled();
    await expect(page.locator("#syncStatus")).toHaveText("");
    await context.close();
  });

  test("creating: any other failure shows the generic alert", async ({ browser }) => {
    const { context, page } = await newDevice(browser);
    await page.route("**/api/calendars", (route) => route.abort());
    await openSettings(page);
    await page.click("#syncCreateBtn");
    await expect(page.locator("#infoDialogText")).toHaveText(
      "Der gemeinsame Kalender konnte nicht eingerichtet werden. Versuch es später noch mal."
    );
    await context.close();
  });

  test("syncing: a 413 (calendar full / body too large) is a sync error, not a crash", async ({ browser }) => {
    const { context, page } = await newDevice(browser);
    await createOnlineCalendar(page);
    await page.route("**/api/changes", (route) =>
      route.request().method() === "POST"
        ? route.fulfill({ status: 413, headers: { "Access-Control-Allow-Origin": "*" }, contentType: "application/json", body: '{"error":"calendar_full"}' })
        : route.continue()
    );
    await closeSheet(page);
    await tapDay(page, await currentMonthDate(page, 5));
    await syncNow(page);
    expect(await page.evaluate(() => syncEngine.status())).toEqual({ state: "error", error: 413 });
    await expect(page.locator("#readOnlyNote")).toHaveText("Synchronisieren gerade nicht möglich. Es wird später erneut versucht.");
    await openSettings(page);
    await expect(page.locator("#syncStatus")).toHaveText("Synchronisieren gerade nicht möglich. Es wird später erneut versucht.");
    await context.close();
  });
});
