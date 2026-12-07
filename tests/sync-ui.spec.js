// The online calendar as a user sees it: separate browser contexts play the
// two parents' phones and a child's phone, talking to the real worker.
const { test, expect } = require("@playwright/test");

const { API_BASE: API } = require("./support/env");
const { afterPageTimers, spyOnFetch, fetchedUrls } = require("./support/page-probes");
const { closeDialogAndSettle } = require("./support/dialogs");

// The app's own delays (app-push.js, sync.js, app-grid.js).
const PUSH_SYNC_DEBOUNCE_MS = 1500;
const SCHEDULE_DELAY_MS = 800;
const LONG_PRESS_MS = 500;

async function newDevice(browser, { url = "/", beforeGoto } = {}) {
  // No service worker: on a first visit it would install and reload the page
  // in the middle of a test, which is app behavior but not what's tested here.
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: "block" });
  await context.addInitScript((api) => {
    window.KK_API_BASE = api;
    // Headless Chromium has no share sheet: capture what would be shared.
    navigator.share = async (data) => {
      window.__shared = data;
    };
  }, API);
  const page = await context.newPage();
  const dialogs = [];
  page.on("pageerror", (err) => console.log(`[pageerror] ${err.message}`));
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.message());
    dialog.dismiss();
  });
  if (beforeGoto) await beforeGoto(page);
  await page.goto(url, { waitUntil: "load" });
  await page.waitForFunction(() => document.getElementById("dayGrid").children.length > 0);
  return { context, page, dialogs };
}

async function currentMonthDate(page, index = 8) {
  return page.locator(".day-cell:not(.outside)").nth(index).getAttribute("data-date");
}

async function tapDay(page, date) {
  // force: read-only days without a note are aria-disabled, which click() refuses to act on
  await page.locator(`.day-cell[data-date="${date}"]`).click({ force: true });
}

async function syncNow(page) {
  await page.evaluate(() => syncEngine.sync());
}

async function openSettings(page) {
  if (!(await page.locator("#settingsDialog").evaluate((d) => d.open))) await page.click("#settingsBtn");
}

async function closeSettings(page) {
  await page.keyboard.press("Escape");
  await page.waitForSelector("#settingsDialog:not([open])", { state: "attached" });
}

// Leaves the settings dialog open, like the real flow: the share buttons live in it.
async function createOnlineCalendar(page) {
  await openSettings(page);
  await page.click("#syncCreateBtn");
  await expect(page.locator("#syncParentActions")).toBeVisible();
  await page.waitForFunction(() => syncEngine.status().state === "idle" && syncEngine.lastSyncAt());
}

async function shareLink(page, kind) {
  await openSettings(page);
  await page.evaluate(() => {
    window.__shared = null;
  });
  await page.click(kind === "kids" ? "#shareKidsLinkBtn" : "#shareParentLinkBtn");
  await page.waitForFunction(() => window.__shared);
  return page.evaluate(() => window.__shared.url);
}

async function entry(page, date) {
  return page.evaluate((d) => state.entries[d] ?? null, date);
}

test.describe("without an online calendar", () => {
  test("makes no network requests to the API and shows the setup option", async ({ browser }) => {
    const { context, page } = await newDevice(browser);
    await spyOnFetch(page);
    const date = await currentMonthDate(page);
    await tapDay(page, date);
    // Past both the sync and the reminder-upload debounce an edit would start.
    await afterPageTimers(page, Math.max(SCHEDULE_DELAY_MS, PUSH_SYNC_DEBOUNCE_MS));
    expect((await fetchedUrls(page)).filter((u) => u.startsWith(API))).toEqual([]);
    await page.click("#settingsBtn");
    await expect(page.locator("#syncCreateBtn")).toBeVisible();
    await expect(page.locator("#syncParentActions")).toBeHidden();
    await expect(page.locator("#syncLeaveBtn")).toBeHidden();
    await expect(page.locator("body")).not.toHaveClass(/read-only/);
    await context.close();
  });

  // Was an alert after tapping the button; now the switch is disabled and
  // its footer says why, before anyone taps.
  test("reminders ask for an online calendar first", async ({ browser }) => {
    const { context, page, dialogs } = await newDevice(browser);
    await page.click("#settingsBtn");
    const toggle = page.getByRole("switch", { name: "Erinnerung vor dem Wechsel" });
    await expect(toggle).toBeDisabled();
    await expect(toggle).not.toBeChecked();
    await expect(toggle).toHaveAccessibleDescription(/gemeinsamen Kalender/);
    await toggle.scrollIntoViewIfNeeded();
    await toggle.click({ force: true });
    // A native dialog would be raised (and recorded) before click() returns;
    // no in-app alert either.
    await expect(page.locator("#infoDialog")).toHaveJSProperty("open", false);
    expect(dialogs).toEqual([]);
    await context.close();
  });
});

test.describe("creating and sharing", () => {
  test("uploads the existing days and shows the management buttons", async ({ browser }) => {
    const { context, page } = await newDevice(browser);
    const date = await currentMonthDate(page);
    await tapDay(page, date);
    await createOnlineCalendar(page);
    await expect(page.locator("#syncStatus")).toContainText("Gemeinsamer Kalender eingerichtet");
    await expect(page.locator("#syncLeaveBtn")).toBeVisible();
    await expect(page.locator("#syncCreateActions")).toBeHidden();
    // The server really has the day: a second device joining sees it.
    const link = await shareLink(page, "parent");
    const other = await newDevice(browser, { url: link });
    await expect.poll(() => entry(other.page, date)).toBe("p1");
    await context.close();
    await other.context.close();
  });

  test("links carry the keys in the URL fragment only", async ({ browser }) => {
    const { context, page } = await newDevice(browser);
    await createOnlineCalendar(page);
    const parent = new URL(await shareLink(page, "parent"));
    const kids = new URL(await shareLink(page, "kids"));
    expect(parent.search).toBe("");
    expect(parent.hash).toMatch(/^#k=[\w-]{43}&r=[\w-]{43}$/);
    expect(kids.search).toBe("");
    expect(kids.hash).toMatch(/^#k=[\w-]{43}$/);
    // The kid link is the read key, which the parent link also carries.
    expect(new URLSearchParams(parent.hash.slice(1)).get("r")).toBe(new URLSearchParams(kids.hash.slice(1)).get("k"));
    await context.close();
  });

  test("falls back to copying the link when there is no share sheet", async ({ browser }) => {
    const { context, page } = await newDevice(browser);
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await createOnlineCalendar(page);
    await page.evaluate(() => {
      navigator.share = undefined;
    });
    await page.click("#shareParentLinkBtn");
    await expect(page.locator("#syncStatus")).toContainText("Link kopiert");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(/#k=[\w-]{43}&r=[\w-]{43}$/);
    await context.close();
  });
});

test.describe("opening a link", () => {
  test("joins, shows the shared days and strips the key from the address bar", async ({ browser }) => {
    const a = await newDevice(browser);
    const date = await currentMonthDate(a.page);
    await tapDay(a.page, date);
    await createOnlineCalendar(a.page);
    const link = await shareLink(a.page, "parent");

    const b = await newDevice(browser, { url: link });
    await expect.poll(() => entry(b.page, date)).toBe("p1");
    expect(new URL(b.page.url()).hash).toBe("");
    expect(await b.page.evaluate(() => syncEngine.role())).toBe("write");
    await expect(b.page.locator("body")).not.toHaveClass(/read-only/);
    await a.context.close();
    await b.context.close();
  });

  test("asks before replacing local data, and keeps it when declined", async ({ browser }) => {
    const a = await newDevice(browser);
    await createOnlineCalendar(a.page);
    const link = await shareLink(a.page, "parent");

    const b = await newDevice(browser);
    const date = await currentMonthDate(b.page, 12);
    await tapDay(b.page, date);
    await b.page.goto("about:blank");
    await b.page.goto(link, { waitUntil: "load" });
    await b.page.waitForSelector("#confirmDialog[open]");
    await expect(b.page.locator("#confirmDialogText")).toContainText("ersetzt");
    // The answer is acted on in the dialog's close handler: wait for it.
    await closeDialogAndSettle(b.page, "#confirmDialog", () => b.page.click('#confirmDialog button[value="decline"]'));
    expect(await b.page.evaluate(() => syncEngine.isEnabled())).toBe(false);
    expect(await entry(b.page, date)).toBe("p1");
    await a.context.close();
    await b.context.close();
  });

  test("replaces local data when accepted", async ({ browser }) => {
    const a = await newDevice(browser);
    const sharedDate = await currentMonthDate(a.page, 3);
    await tapDay(a.page, sharedDate);
    await createOnlineCalendar(a.page);
    const link = await shareLink(a.page, "parent");

    const b = await newDevice(browser);
    const localDate = await currentMonthDate(b.page, 15);
    await tapDay(b.page, localDate);
    await b.page.goto("about:blank");
    await b.page.goto(link, { waitUntil: "load" });
    await b.page.waitForSelector("#confirmDialog[open]");
    await b.page.click('#confirmDialog button[value="accept"]');
    await expect.poll(() => entry(b.page, sharedDate)).toBe("p1");
    expect(await entry(b.page, localDate)).toBeNull();
    await a.context.close();
    await b.context.close();
  });

  test("keeps the key in the URL until joining has finished, so a reload can retry", async ({ browser }) => {
    const source = await newDevice(browser);
    await createOnlineCalendar(source.page);
    const link = await shareLink(source.page, "parent");
    const key = new URL(link).hash;

    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const joiner = await newDevice(browser, {
      url: link,
      beforeGoto: (page) =>
        page.route("**/api/changes?since=0&limit=1000", async (route) => {
          await gate;
          await route.continue();
        }),
    });
    expect(await joiner.page.evaluate(() => location.hash)).toBe(key);
    release();
    await joiner.page.waitForFunction(() => syncEngine.isEnabled());
    await expect.poll(() => joiner.page.evaluate(() => location.hash)).toBe("");
    await source.context.close();
    await joiner.context.close();
  });

  // Migrated from window.alert (a no-op in an iOS home-screen app) to the in-app info alert.
  test("tells the user when the link is invalid", async ({ browser }) => {
    const bogus = `/#k=${"A".repeat(43)}`;
    const { context, page, dialogs } = await newDevice(browser, { url: bogus });
    await expect(page.locator("#infoDialog")).toHaveJSProperty("open", true);
    await expect(page.locator("#infoDialogTitle")).toHaveText("Link ungültig");
    expect(dialogs).toEqual([]);
    await context.close();
  });

  test("ignores a malformed link silently", async ({ browser }) => {
    const { context, page, dialogs } = await newDevice(browser, { url: "/#k=zu-kurz" });
    expect(dialogs).toEqual([]);
    expect(await page.evaluate(() => syncEngine.isEnabled())).toBe(false);
    await context.close();
  });
});

test.describe("two parents", () => {
  async function twoParents(browser) {
    const a = await newDevice(browser);
    await createOnlineCalendar(a.page);
    const link = await shareLink(a.page, "parent");
    await closeSettings(a.page);
    const b = await newDevice(browser, { url: link });
    await b.page.waitForFunction(() => syncEngine.isEnabled() && syncEngine.lastSyncAt());
    return { a, b };
  }

  test("an edit by one parent shows up for the other", async ({ browser }) => {
    const { a, b } = await twoParents(browser);
    const date = await currentMonthDate(a.page);
    await tapDay(a.page, date);
    await syncNow(a.page);
    await syncNow(b.page);
    expect(await entry(b.page, date)).toBe("p1");
    // ...including repainting what is on screen.
    await expect(b.page.locator(`.day-cell[data-date="${date}"]`)).toHaveClass(/p1/);
    await a.context.close();
    await b.context.close();
  });

  test("notes and clearing a day sync too", async ({ browser }) => {
    const { a, b } = await twoParents(browser);
    const date = await currentMonthDate(a.page, 10);
    await a.page.locator(`.day-cell[data-date="${date}"]`).dispatchEvent("pointerdown", { isPrimary: true });
    await a.page.waitForSelector("#noteDialog[open]");
    await a.page.fill("#noteInput", "Kinderarzt 15 Uhr");
    await a.page.click('#noteDialog button[value="save"]');
    // The note is saved in the dialog's "close" handler, which runs after the click returns.
    await a.page.waitForFunction((d) => state.notes[d], date);
    await syncNow(a.page);
    await syncNow(b.page);
    expect(await b.page.evaluate((d) => state.notes[d], date)).toBe("Kinderarzt 15 Uhr");
    await a.context.close();
    await b.context.close();
  });

  // Both parents start from the same synced day (p1). Parent B layers p2 on
  // top (-> "both") and syncs first; parent A then taps with the p1 brush,
  // which clears the day (p1 + p1 -> none): two different results.
  async function clashOnOneDay(browser) {
    const { a, b } = await twoParents(browser);
    const date = await currentMonthDate(a.page);
    await tapDay(a.page, date);
    await syncNow(a.page);
    await syncNow(b.page);
    // A is offline while B edits, so a background sync (focus/poll) cannot
    // pull B's change before A taps and make the clash nondeterministic.
    await a.context.setOffline(true);
    await b.page.click("#p2Brush");
    await tapDay(b.page, date);
    await syncNow(b.page);
    expect(await entry(b.page, date)).toBe("both");
    await tapDay(a.page, date);
    expect(await entry(a.page, date)).toBeNull();
    await a.context.setOffline(false);
    const running = syncNow(a.page);
    await a.page.waitForSelector("#conflictDialog[open]");
    await expect(a.page.locator("#conflictDialogText")).toContainText("inzwischen");
    await expect(a.page.locator("#conflictDialogText")).toContainText(new Date().toLocaleString("de-DE", { month: "long" }));
    return { a, b, date, running };
  }

  test("a clash on the same day opens the conflict dialog; keeping the other version applies it", async ({ browser }) => {
    const { a, b, date, running } = await clashOnOneDay(browser);
    await a.page.click('#conflictDialog button[value="theirs"]');
    await running;
    expect(await entry(a.page, date)).toBe("both");
    await expect(a.page.locator(`.day-cell[data-date="${date}"]`)).toHaveClass(/both/);
    await syncNow(b.page);
    expect(await entry(b.page, date)).toBe("both");
    await a.context.close();
    await b.context.close();
  });

  test("overwriting in a conflict pushes my version to the other parent", async ({ browser }) => {
    const { a, b, date, running } = await clashOnOneDay(browser);
    await a.page.click('#conflictDialog button[value="mine"]');
    await running;
    expect(await entry(a.page, date)).toBeNull();
    await syncNow(b.page);
    expect(await entry(b.page, date)).toBeNull();
    await a.context.close();
    await b.context.close();
  });

  test("dismissing the conflict dialog keeps the other version (never overwrites)", async ({ browser }) => {
    const { a, b, date, running } = await clashOnOneDay(browser);
    await a.page.keyboard.press("Escape");
    await running;
    expect(await entry(a.page, date)).toBe("both");
    await syncNow(b.page);
    expect(await entry(b.page, date)).toBe("both");
    await a.context.close();
    await b.context.close();
  });

  test("works offline and catches up afterwards", async ({ browser }) => {
    const { a, b } = await twoParents(browser);
    const date = await currentMonthDate(a.page);
    await a.context.setOffline(true);
    await tapDay(a.page, date);
    await syncNow(a.page);
    await openSettings(a.page);
    await expect(a.page.locator("#syncStatus")).toContainText("Offline");
    await closeSettings(a.page);
    await a.context.setOffline(false);
    await syncNow(a.page);
    await syncNow(b.page);
    expect(await entry(b.page, date)).toBe("p1");
    await a.context.close();
    await b.context.close();
  });
});

test.describe("child's phone (read-only link)", () => {
  async function parentAndKid(browser) {
    const parent = await newDevice(browser);
    const date = await currentMonthDate(parent.page);
    await tapDay(parent.page, date);
    await parent.page.locator(`.day-cell[data-date="${date}"]`).dispatchEvent("pointerdown", { isPrimary: true });
    await parent.page.waitForSelector("#noteDialog[open]");
    await parent.page.fill("#noteInput", "Zoo");
    await parent.page.click('#noteDialog button[value="save"]');
    await parent.page.waitForFunction((d) => state.notes[d], date);
    await createOnlineCalendar(parent.page);
    const kidsLink = await shareLink(parent.page, "kids");
    await closeSettings(parent.page);
    const kid = await newDevice(browser, { url: kidsLink });
    await expect.poll(() => entry(kid.page, date)).toBe("p1");
    return { parent, kid, date };
  }

  test("sees the calendar, but the editing tools are gone", async ({ browser }) => {
    const { parent, kid } = await parentAndKid(browser);
    expect(await kid.page.evaluate(() => syncEngine.role())).toBe("read");
    await expect(kid.page.locator("body")).toHaveClass(/read-only/);
    await expect(kid.page.locator(".brush-group")).toBeHidden();
    await expect(kid.page.locator("#paintModeBtn")).toBeHidden();
    await expect(kid.page.locator("#undoBtn")).toBeHidden();
    await expect(kid.page.locator("#readOnlyNote")).toContainText("Nur ansehen");
    await parent.context.close();
    await kid.context.close();
  });

  test("tapping a day changes nothing", async ({ browser }) => {
    const { parent, kid, date } = await parentAndKid(browser);
    const other = await currentMonthDate(kid.page, 20);
    await tapDay(kid.page, other);
    await tapDay(kid.page, date);
    expect(await entry(kid.page, other)).toBeNull();
    expect(await entry(kid.page, date)).toBe("p1");
    await parent.context.close();
    await kid.context.close();
  });

  test("can read a note but not change it, and an empty day has no dialog", async ({ browser }) => {
    const { parent, kid, date } = await parentAndKid(browser);
    await syncNow(kid.page);
    await kid.page.locator(`.day-cell[data-date="${date}"]`).dispatchEvent("pointerdown", { isPrimary: true });
    await kid.page.waitForSelector("#noteDialog[open]");
    await expect(kid.page.locator("#noteInput")).toHaveValue("Zoo");
    await expect(kid.page.locator("#noteInput")).toHaveJSProperty("readOnly", true);
    // Note sheet: a viewer sees the note as plain text and only "Fertig".
    await expect(kid.page.locator("#noteInput")).toBeHidden();
    await expect(kid.page.locator("#noteReadText")).toHaveText("Zoo");
    await expect(kid.page.locator('#noteDialog button[value="cancel"]')).toHaveText("Fertig");
    await expect(kid.page.locator('#noteDialog button[value="save"]')).toBeHidden();
    await expect(kid.page.locator("#noteDeleteBtn")).toBeHidden();
    await kid.page.click('#noteDialog button[value="cancel"]');
    await kid.page.waitForSelector("#noteDialog:not([open])", { state: "attached" });
    expect(await kid.page.evaluate((d) => state.notes[d], date)).toBe("Zoo");

    const empty = await currentMonthDate(kid.page, 22);
    await kid.page.locator(`.day-cell[data-date="${empty}"]`).dispatchEvent("pointerdown", { isPrimary: true });
    await afterPageTimers(kid.page, LONG_PRESS_MS);
    await expect(kid.page.locator("#noteDialog")).toHaveJSProperty("open", false);
    await parent.context.close();
    await kid.context.close();
  });

  test("cannot change settings or restore a backup", async ({ browser }) => {
    const { parent, kid } = await parentAndKid(browser);
    await kid.page.click("#settingsBtn");
    await expect(kid.page.locator("#p1NameInput")).toBeDisabled();
    await expect(kid.page.locator("#p1ColorInput")).toBeDisabled();
    await expect(kid.page.locator("#restoreBtn")).toBeHidden();
    await expect(kid.page.locator("#syncParentActions")).toBeHidden();
    await expect(kid.page.locator("#syncKeyActions")).toBeHidden();
    await expect(kid.page.locator("#syncHint")).toContainText("nur an");
    await parent.context.close();
    await kid.context.close();
  });

  test("the server refuses writes with the read key, whatever the UI does", async ({ browser }) => {
    const { parent, kid, date } = await parentAndKid(browser);
    const status = await kid.page.evaluate(
      async ({ api, d }) => {
        const key = syncEngine.key();
        const res = await fetch(`${api}/api/changes`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
          body: JSON.stringify({ changes: [{ key: `d:${d}`, value: { o: "p2" }, baseRev: 0 }], force: true }),
        });
        return res.status;
      },
      { api: API, d: date }
    );
    expect(status).toBe(403);
    await parent.context.close();
    await kid.context.close();
  });

  test("follows the parent's changes", async ({ browser }) => {
    const { parent, kid, date } = await parentAndKid(browser);
    await parent.page.click("#p2Brush");
    await tapDay(parent.page, date);
    await syncNow(parent.page);
    await syncNow(kid.page);
    expect(await entry(kid.page, date)).toBe("both");
    await parent.context.close();
    await kid.context.close();
  });

  test("a renewed kid link locks the old one out with a clear message", async ({ browser }) => {
    const { parent, kid } = await parentAndKid(browser);
    await openSettings(parent.page);
    await parent.page.evaluate(() => {
      window.__shared = null;
    });
    await parent.page.click("#rotateKidsLinkBtn");
    await parent.page.waitForSelector("#confirmDialog[open]");
    await parent.page.click('#confirmDialog button[value="accept"]');
    await parent.page.waitForFunction(() => window.__shared);
    const newLink = await parent.page.evaluate(() => window.__shared.url);

    await syncNow(kid.page);
    await expect(kid.page.locator("#readOnlyNote")).toContainText("Link gilt nicht mehr");

    const kid2 = await newDevice(browser, { url: newLink });
    await kid2.page.waitForFunction(() => syncEngine.lastSyncAt());
    expect(await kid2.page.evaluate(() => syncEngine.role())).toBe("read");
    await parent.context.close();
    await kid.context.close();
    await kid2.context.close();
  });
});

test.describe("leaving", () => {
  test("keeps the local data and stops syncing", async ({ browser }) => {
    const { context, page } = await newDevice(browser);
    const date = await currentMonthDate(page);
    await tapDay(page, date);
    await createOnlineCalendar(page);
    await page.click("#syncLeaveBtn");
    await page.waitForSelector("#confirmDialog[open]");
    await page.click('#confirmDialog button[value="accept"]');
    await expect(page.locator("#syncCreateBtn")).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem("kk.sync"))).toBeNull();
    expect(await entry(page, date)).toBe("p1");
    await context.close();
  });

  test("declining keeps everything as it was", async ({ browser }) => {
    const { context, page } = await newDevice(browser);
    await createOnlineCalendar(page);
    await page.click("#syncLeaveBtn");
    await page.waitForSelector("#confirmDialog[open]");
    await closeDialogAndSettle(page, "#confirmDialog", () => page.click('#confirmDialog button[value="decline"]'));
    expect(await page.evaluate(() => syncEngine.isEnabled())).toBe(true);
    await context.close();
  });
});

test.describe("reminders", () => {
  test("a parent's device uploads the upcoming handovers with its key", async ({ browser }) => {
    const { context, page } = await newDevice(browser);
    await createOnlineCalendar(page);
    await page.evaluate(() => localStorage.setItem("kk.push.enabled.v2", "1"));
    const request = page.waitForRequest((r) => r.url() === `${API}/api/handovers`);
    await page.evaluate(() => {
      const today = new Date();
      for (let i = 1; i <= 6; i++) {
        const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() + i);
        state.entries[dateKey(d)] = i <= 3 ? "p1" : "p2";
      }
      syncPushHandoversDebounced();
    });
    const sent = await request;
    expect(sent.headers().authorization).toMatch(/^Bearer [\w-]{43}$/);
    const body = sent.postDataJSON();
    // Tomorrow's first painted day counts as a handover to Papa, day 4 one to Mama.
    expect(body.handovers.map((h) => h.toOwnerName)).toEqual(["Papa", "Mama"]);
    await context.close();
  });

  test("an install from before the online calendar has to enable reminders again", async ({ browser }) => {
    const { context, page } = await newDevice(browser);
    await page.evaluate(() => localStorage.setItem("kk.notificationsEnabled", "1"));
    await page.reload({ waitUntil: "load" });
    await page.click("#settingsBtn");
    await expect(page.locator("#notificationsBtn")).not.toBeChecked();
    await context.close();
  });

  test("a read-only device never uploads handovers", async ({ browser }) => {
    const parent = await newDevice(browser);
    await createOnlineCalendar(parent.page);
    const kid = await newDevice(browser, { url: await shareLink(parent.page, "kids") });
    await kid.page.waitForFunction(() => syncEngine.lastSyncAt());
    await kid.page.evaluate(() => localStorage.setItem("kk.push.enabled.v2", "1"));
    await spyOnFetch(kid.page);
    await kid.page.evaluate(() => syncPushHandoversDebounced());
    await afterPageTimers(kid.page, PUSH_SYNC_DEBOUNCE_MS);
    expect((await fetchedUrls(kid.page)).filter((u) => u.endsWith("/api/handovers"))).toEqual([]);
    await parent.context.close();
    await kid.context.close();
  });
});
