// One change the server refuses (400 invalid_change, e.g. the impossible day
// "2026-02-31") used to fail its whole chunk on every run, and since a sync
// pushes before it pulls, the device then never received anything again.
// Engine level (Node, real worker) and app level (browsers, real worker).
const { test, expect } = require("@playwright/test");
const { createSyncEngine } = require("../sync.js");

const { API_BASE: API } = require("./support/env");

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

function device({ fetchImpl } = {}) {
  const app = { data: {} };
  const posted = [];
  const engine = createSyncEngine({
    apiBase: API,
    storage: memoryStorage(),
    fetchImpl: async (url, init) => {
      if (init.method === "POST" && url.endsWith("/api/changes")) posted.push(JSON.parse(init.body).changes.map((c) => c.key));
      return (fetchImpl ?? fetch)(url, init);
    },
    adapter: {
      snapshot: () => JSON.parse(JSON.stringify(app.data)),
      apply(items, options) {
        if (options.replace) app.data = {};
        for (const { key, value } of items) {
          if (value === null) delete app.data[key];
          else app.data[key] = value;
        }
        return true;
      },
      resolveConflicts: async () => "theirs",
      onChange() {},
    },
  });
  return { app, engine, posted };
}

test.describe("sync engine with a change the server refuses", () => {
  test("sets the refused change aside, sends the rest and still receives", async () => {
    const a = device();
    a.app.data = {
      "d:2026-02-31": { o: "p1" },
      "d:2026-05-01": { o: "p2" },
      "d:2026-05-02": { n: "Zahnarzt" },
    };
    const keys = await a.engine.createCalendar();
    expect(a.engine.status().state).toBe("idle");

    const b = device();
    await b.engine.join(keys.writeKey, keys.readKey);
    expect(b.app.data).toEqual({ "d:2026-05-01": { o: "p2" }, "d:2026-05-02": { n: "Zahnarzt" } });

    // The other parent's edits arrive.
    b.app.data["d:2026-05-03"] = { o: "both", s: "p2" };
    await b.engine.sync();
    await a.engine.sync();
    expect(a.app.data["d:2026-05-03"]).toEqual({ o: "both", s: "p2" });
    expect(a.engine.status().state).toBe("idle");

    // Set aside for good: later runs do not send it again.
    a.posted.length = 0;
    a.app.data["d:2026-05-04"] = { o: "p1" };
    await a.engine.sync();
    expect(a.posted).toEqual([["d:2026-05-04"]]);
  });

  test("a fixed value for a refused key is sent again", async () => {
    const a = device();
    a.app.data = { settings: { p1Name: "", p2Name: "Mama", p1Color: "#a3cf8f", p2Color: "#f7dd86" } };
    const keys = await a.engine.createCalendar();
    expect(a.engine.status().state).toBe("idle");
    a.app.data.settings = { ...a.app.data.settings, p1Name: "Papa" };
    await a.engine.sync();
    const b = device();
    await b.engine.join(keys.writeKey, keys.readKey);
    expect(b.app.data.settings.p1Name).toBe("Papa");
  });

  test("the other parent's version replaces a refused one", async () => {
    const a = device();
    a.app.data = { settings: { p1Name: "", p2Name: "Mama", p1Color: "#a3cf8f", p2Color: "#f7dd86" } };
    const keys = await a.engine.createCalendar();
    const b = device();
    await b.engine.join(keys.writeKey, keys.readKey);
    b.app.data.settings = { p1Name: "Papa", p2Name: "Mama", p1Color: "#a3cf8f", p2Color: "#f7dd86" };
    await b.engine.sync();

    await a.engine.sync();
    expect(a.app.data.settings.p1Name).toBe("Papa");
    expect(a.engine.status().state).toBe("idle");
    // Settled: nothing is held back or sent again.
    a.posted.length = 0;
    await a.engine.sync();
    expect(a.posted).toEqual([]);
  });

  test("a 400 that names no change (a proxy, a malformed request) sets nothing aside", async () => {
    let refusePosts = false;
    const a = device({
      fetchImpl: (url, init) =>
        refusePosts && init.method === "POST"
          ? Promise.resolve(new Response("Bad Request", { status: 400 }))
          : fetch(url, init),
    });
    const keys = await a.engine.createCalendar();
    refusePosts = true;
    a.app.data["d:2026-05-03"] = { o: "p1" };
    await a.engine.sync();
    expect(a.engine.status()).toEqual({ state: "error", error: 400 });

    refusePosts = false;
    await a.engine.sync();
    expect(a.engine.status().state).toBe("idle");
    const b = device();
    await b.engine.join(keys.writeKey, keys.readKey);
    expect(b.app.data["d:2026-05-03"]).toEqual({ o: "p1" });
  });

  test("another refused push (4xx) still lets the pull through, then reports the error", async () => {
    let refusePosts = false;
    const a = device({
      fetchImpl: (url, init) =>
        refusePosts && init.method === "POST" && url.endsWith("/api/changes")
          ? Promise.resolve(new Response(JSON.stringify({ error: "calendar_full" }), { status: 413 }))
          : fetch(url, init),
    });
    a.app.data = { "d:2026-05-01": { o: "p1" } };
    const keys = await a.engine.createCalendar();
    const b = device();
    await b.engine.join(keys.writeKey, keys.readKey);
    b.app.data["d:2026-05-02"] = { o: "p2" };
    await b.engine.sync();

    refusePosts = true;
    a.app.data["d:2026-05-03"] = { o: "p1" };
    await a.engine.sync();
    expect(a.app.data["d:2026-05-02"]).toEqual({ o: "p2" });
    expect(a.engine.status()).toEqual({ state: "error", error: 413 });

    // Kept, not set aside: sent as soon as the server takes it again.
    refusePosts = false;
    await a.engine.sync();
    expect(a.engine.status().state).toBe("idle");
    await b.engine.sync();
    expect(b.app.data["d:2026-05-03"]).toEqual({ o: "p1" });
  });
});

async function newDevice(browser, { url = "/", localData } = {}) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: "block" });
  await context.addInitScript(
    ({ api, localData }) => {
      window.KK_API_BASE = api;
      navigator.share = async (data) => {
        window.__shared = data;
      };
      // Seeded once, as if left behind by an older app version or a backup.
      if (localData && !sessionStorage.getItem("seeded")) {
        sessionStorage.setItem("seeded", "1");
        for (const [key, value] of Object.entries(localData)) localStorage.setItem(key, JSON.stringify(value));
      }
    },
    { api: API, localData }
  );
  const page = await context.newPage();
  page.on("dialog", (dialog) => dialog.dismiss());
  await page.goto(url, { waitUntil: "load" });
  await page.waitForFunction(() => document.getElementById("dayGrid").children.length > 0);
  return { context, page };
}

const settled = (page) => page.waitForFunction(() => syncEngine.status().state !== "syncing" && !syncEngine.hasPendingKey());

test.describe("app with an impossible day in its stored data", () => {
  test("creating a calendar syncs the real days, and the other parent's edits arrive", async ({ browser }) => {
    const a = await newDevice(browser, {
      localData: {
        "kk.entries": { "2026-02-31": "p1", "2026-13-01": "p2", "2026-05-01": "p2" },
        "kk.notes": { "2026-02-30": "weg", "2026-05-02": "Zahnarzt" },
        "kk.splitOrder": { "2026-02-31": "p1" },
      },
    });
    expect(await a.page.evaluate(() => Object.keys(state.entries))).toEqual(["2026-05-01"]);

    await a.page.click("#settingsBtn");
    await a.page.click("#syncCreateBtn");
    await expect(a.page.locator("#syncParentActions")).toBeVisible();
    await settled(a.page);
    expect(await a.page.evaluate(() => syncEngine.status().state)).toBe("idle");

    await a.page.evaluate(() => {
      window.__shared = null;
    });
    await a.page.click("#shareParentLinkBtn");
    await a.page.waitForFunction(() => window.__shared);
    const link = await a.page.evaluate(() => window.__shared.url);
    await a.page.keyboard.press("Escape");

    const b = await newDevice(browser, { url: link });
    await b.page.waitForFunction(() => syncEngine.isEnabled() && syncEngine.lastSyncAt());
    expect(await b.page.evaluate(() => state.entries)).toEqual({ "2026-05-01": "p2" });
    expect(await b.page.evaluate(() => state.notes)).toEqual({ "2026-05-02": "Zahnarzt" });

    await b.page.evaluate(() => {
      state.entries["2026-05-09"] = "p1";
      saveEntryState();
      return syncEngine.sync();
    });
    await a.page.evaluate(() => syncEngine.sync());
    expect(await a.page.evaluate(() => state.entries["2026-05-09"] ?? null)).toBe("p1");
    expect(await a.page.evaluate(() => syncEngine.status().state)).toBe("idle");
    await a.context.close();
    await b.context.close();
  });

  test("a restored backup drops impossible days and non-text notes", async ({ browser }) => {
    const a = await newDevice(browser);
    const backup = {
      version: 2,
      entries: { "2026-02-31": "p1", "2026-05-01": "both", "1900-01-01": "p1" },
      splitOrder: { "2026-05-01": "p2", "2026-13-01": "p1" },
      notes: { "2026-05-01": `  ${"n".repeat(199)} 😀`, "2026-05-02": 42, "2026-04-31": "weg" },
      settings: { p1Name: "Papa", p2Name: "Mama", p1Color: "#1234567", p2Color: "#f7dd86" },
    };
    await a.page.click("#settingsBtn");
    await a.page.setInputFiles("#restoreInput", {
      name: "backup.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(backup)),
    });
    await a.page.click('#confirmDialog button[value="accept"]');
    await a.page.waitForSelector("#infoDialog[open]");
    const restored = await a.page.evaluate(() => ({
      entries: state.entries,
      splitOrder: state.splitOrder,
      notes: state.notes,
      p1Color: state.settings.p1Color,
    }));
    expect(restored).toEqual({
      entries: { "2026-05-01": "both" },
      splitOrder: { "2026-05-01": "p2" },
      notes: { "2026-05-01": "n".repeat(199) },
      p1Color: "#a3cf8f",
    });
    await a.context.close();
  });
});
