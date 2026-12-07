// Einstellungen → "Mit Einladungslink verbinden…": an app added to the iPhone's
// Home Screen has its own, empty storage (separate from Safari), and the key
// is stripped from the address once a link was opened, so the installed app
// starts unconnected. The link (or just a key) is pasted in by hand instead.
// End to end against the real worker: separate browser contexts play the
// phones. Also: "Eltern-/Kinder-Link kopieren" and the first-launch tip in the
// installed app.
const { test, expect } = require("@playwright/test");

const { API_BASE: API } = require("./support/env");

test.use({ serviceWorkers: "block" });

/**
 * A phone. `standalone`: runs as the installed Home Screen app (both ways iOS
 * and the standard report it). `clipboard`: "granted" (readText answers
 * window.__clipText), "denied" (NotAllowedError) or "unavailable" (no
 * navigator.clipboard.readText). Every writeText lands in window.__copied.
 */
async function newDevice(browser, { url = "/index.html", standalone = false, clipboard = "granted", entries, lang = "de-DE", scheme = "light" } = {}) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    serviceWorkers: "block",
    reducedMotion: "reduce",
    colorScheme: scheme,
    locale: lang,
  });
  await context.addInitScript(
    ({ api, standalone, clipboard, entries }) => {
      window.KK_API_BASE = api;
      navigator.share = async (data) => {
        window.__shared = data;
      };
      window.__opened = [];
      const showModal = HTMLDialogElement.prototype.showModal;
      HTMLDialogElement.prototype.showModal = function () {
        window.__opened.push(this.id);
        return showModal.call(this);
      };
      if (standalone) {
        Object.defineProperty(navigator, "standalone", { value: true, configurable: true });
        const matchMedia = window.matchMedia.bind(window);
        window.matchMedia = (query) =>
          /display-mode:\s*standalone/.test(query)
            ? { matches: true, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null }
            : matchMedia(query);
      }
      window.__clipText = "";
      window.__copied = [];
      const fake = {
        writeText: async (text) => {
          window.__copied.push(text);
        },
      };
      if (clipboard === "granted") fake.readText = async () => window.__clipText;
      if (clipboard === "denied")
        fake.readText = async () => {
          throw new DOMException("denied", "NotAllowedError");
        };
      Object.defineProperty(navigator, "clipboard", { value: fake, configurable: true });
      if (entries && !sessionStorage.getItem("seeded")) {
        sessionStorage.setItem("seeded", "1");
        localStorage.setItem("kk.entries", JSON.stringify(entries));
      }
    },
    { api: API, standalone, clipboard, entries }
  );
  const page = await context.newPage();
  const consoleLines = [];
  page.on("console", (m) => consoleLines.push(m.text()));
  page.on("pageerror", (err) => consoleLines.push(`[pageerror] ${err.message}`));
  await page.goto(url, { waitUntil: "load" });
  await page.waitForFunction(() => document.getElementById("dayGrid").children.length > 0);
  return { context, page, consoleLines };
}

async function openSettings(page) {
  if (!(await page.locator("#settingsDialog").evaluate((d) => d.open))) await page.click("#settingsBtn");
  await expect(page.locator("#settingsDialog")).toHaveJSProperty("open", true);
}

async function openConnectSheet(page) {
  await openSettings(page);
  await page.click("#connectLinkBtn");
  await expect(page.locator("#connectDialog")).toHaveJSProperty("open", true);
}

async function createOnlineCalendar(page) {
  await openSettings(page);
  await page.click("#syncCreateBtn");
  await expect(page.locator("#syncParentActions")).toBeVisible();
  await page.waitForFunction(() => syncEngine.status().state === "idle" && syncEngine.lastSyncAt());
}

async function sharedLink(page, kind) {
  await openSettings(page);
  await page.evaluate(() => (window.__shared = null));
  await page.click(kind === "kids" ? "#shareKidsLinkBtn" : "#shareParentLinkBtn");
  await page.waitForFunction(() => window.__shared);
  return page.evaluate(() => window.__shared.url);
}

const keysOf = (link) => {
  const params = new URLSearchParams(new URL(link).hash.slice(1));
  return { key: params.get("k"), readKey: params.get("r") };
};

/** Parent A with an online calendar and one painted day; its parent and kids links. */
async function parentA(browser) {
  const a = await newDevice(browser);
  const date = await a.page.locator(".day-cell:not(.outside)").nth(8).getAttribute("data-date");
  await a.page.locator(`.day-cell[data-date="${date}"]`).click({ force: true });
  await createOnlineCalendar(a.page);
  const parentLink = await sharedLink(a.page, "parent");
  const kidsLink = await sharedLink(a.page, "kids");
  return { a, date, parentLink, kidsLink };
}

async function connectWith(page, text) {
  await openConnectSheet(page);
  await page.fill("#connectInput", text);
  await page.click("#connectSubmitBtn");
}

async function expectConnected(page, role) {
  await expect(page.locator("#connectDialog")).toHaveJSProperty("open", false);
  await page.waitForFunction((r) => syncEngine.role() === r && syncEngine.lastSyncAt(), role);
  await expect(page.locator("#settingsDialog")).toHaveJSProperty("open", true);
  await expect(page.locator("#syncAccess")).toHaveText(role === "write" ? "Rolle Elternteil" : "Rolle Kind (nur ansehen)");
  await expect(page.locator("#connectLinkBtn")).toBeHidden();
  await expect(page.locator("#connectInput")).toHaveValue("");
}

test.describe("Mit Einladungslink verbinden", () => {
  test("the row sits under 'einrichten' while not connected, tinted, and opens a sheet with Abbrechen | title | Verbinden", { tag: "@ios" }, async ({ browser }) => {
    const { context, page } = await newDevice(browser);
    await openSettings(page);
    await expect(page.locator("#syncCreateActions .row")).toHaveText(["Gemeinsamen Kalender einrichten", "Mit Einladungslink verbinden…"]);
    await expect(page.locator("#connectLinkBtn")).toHaveAttribute("aria-haspopup", "dialog");
    await page.click("#connectLinkBtn");
    const sheet = page.locator("#connectDialog");
    await expect(sheet).toHaveJSProperty("open", true);
    await expect(page.locator("#connectDialogTitle")).toHaveText("Mit Link verbinden");
    await expect(page.locator("#connectCancelBtn")).toHaveText("Abbrechen");
    await expect(page.locator("#connectSubmitBtn")).toHaveText("Verbinden");
    await expect(page.locator("#connectPasteBtn")).toHaveText("Einfügen");
    await expect(page.locator("#connectHelp")).toHaveText(
      "Den Link bekommst du vom anderen Elternteil oder aus Safari: Einstellungen → Eltern-Link kopieren."
    );
    const field = page.getByRole("textbox", { name: "Einladungslink" });
    await expect(field).toBeVisible();
    for (const [attr, value] of [
      ["autocomplete", "off"],
      ["autocapitalize", "none"],
      ["autocorrect", "off"],
      ["spellcheck", "false"],
      ["dir", "ltr"],
      ["inputmode", "url"],
    ]) {
      await expect(field, attr).toHaveAttribute(attr, value);
    }
    const geo = await page.evaluate(() => {
      const r = (id) => document.getElementById(id).getBoundingClientRect();
      return {
        font: parseFloat(getComputedStyle(document.getElementById("connectInput")).fontSize),
        cancelLeft: r("connectCancelBtn").right < r("connectDialogTitle").left,
        submitRight: r("connectSubmitBtn").left > r("connectDialogTitle").right,
        fieldHeight: r("connectInput").height,
      };
    });
    expect(geo.font).toBeGreaterThanOrEqual(16);
    expect(geo).toMatchObject({ cancelLeft: true, submitRight: true });
    expect(geo.fieldHeight).toBeLessThan(140); // compact
    // Abbrechen closes; focus goes back to the row.
    await page.click("#connectCancelBtn");
    await expect(sheet).toHaveJSProperty("open", false);
    await expect(page.locator("#connectLinkBtn")).toBeFocused();
    await context.close();
  });

  const VARIANTS = [
    { name: "the full parent link", role: "write", text: ({ parentLink }) => parentLink },
    { name: "the fragment #k=…&r=…", role: "write", text: ({ parentLink }) => new URL(parentLink).hash },
    { name: "k=…&r=… without '#'", role: "write", text: ({ parentLink }) => new URL(parentLink).hash.slice(1) },
    { name: "the bare read key", role: "read", text: ({ kidsLink }) => keysOf(kidsLink).key },
    { name: "the bare write key", role: "write", text: ({ parentLink }) => keysOf(parentLink).key },
    { name: "the link in quotes, on a new line, with a trailing period", role: "write", text: ({ parentLink }) => `\n  "${parentLink}".\n` },
    { name: "the kids link in angle brackets", role: "read", text: ({ kidsLink }) => `<${kidsLink}>` },
  ];

  for (const v of VARIANTS) {
    test(`a fresh device connects with ${v.name}`, async ({ browser }) => {
      const setup = await parentA(browser);
      const b = await newDevice(browser);
      await openSettings(b.page);
      await expect(b.page.locator("#notificationsHint")).toHaveText(/^Geht erst mit einem gemeinsamen Kalender/);
      await connectWith(b.page, v.text(setup));
      await expectConnected(b.page, v.role);
      await expect.poll(() => b.page.evaluate((d) => state.entries[d] ?? null, setup.date)).toBe("p1");
      // Not opened from the Home Screen here: the reminder switch says so, as after a link.
      await expect(b.page.locator("#notificationsHint")).toHaveText("Am Vortag und als Zahl auf dem App-Icon. Öffne die App dafür vom Home-Bildschirm.");
      await expect(b.page.locator("#notificationsBtn")).toBeDisabled();
      const { key, readKey } = keysOf(setup.parentLink);
      const stored = await b.page.evaluate(() => JSON.parse(localStorage.getItem("kk.sync")));
      if (v.role === "read") {
        expect(stored).toMatchObject({ key: readKey, role: "read", readKey: null });
        await expect(b.page.locator("#personsGroup")).toBeHidden();
      } else {
        expect(stored.key).toBe(key);
        expect(stored.readKey).toBe(v.name === "the bare write key" ? null : readKey);
        await expect(b.page.locator("#syncParentActions")).toBeVisible();
      }
      // The address bar never carried a key.
      expect(await b.page.evaluate(() => location.hash)).toBe("");
      await setup.a.context.close();
      await b.context.close();
    });
  }

  test("invalid input gets a clear inline message, nothing is sent, and no key is ever echoed", async ({ browser }) => {
    const { context, page, consoleLines } = await newDevice(browser);
    await openConnectSheet(page);
    const requests = [];
    page.on("request", (r) => {
      if (r.url().startsWith(API)) requests.push(r.url());
    });
    const error = page.locator("#connectError");
    await expect(error).toHaveAttribute("role", "alert");
    const shortKey = "A".repeat(42);
    for (const [text, message] of [
      ["", "Füge zuerst den Link ein."],
      ["   \n ", "Füge zuerst den Link ein."],
      ["Hallo, hier ist der Link", "Das ist kein gültiger Einladungslink. Kopiere den ganzen Link noch einmal."],
      [shortKey, "Das ist kein gültiger Einladungslink. Kopiere den ganzen Link noch einmal."],
      [`https://example.org/#foo=bar`, "Das ist kein gültiger Einladungslink. Kopiere den ganzen Link noch einmal."],
      [`https://example.org/?k=${"B".repeat(43)}`, "Das ist kein gültiger Einladungslink. Kopiere den ganzen Link noch einmal."],
    ]) {
      await page.fill("#connectInput", text);
      await page.click("#connectSubmitBtn");
      await expect(error, JSON.stringify(text)).toHaveText(message);
      await expect(page.locator("#connectInput")).toHaveAttribute("aria-invalid", "true");
      await expect(page.locator("#connectDialog")).toHaveJSProperty("open", true);
    }
    // Typing again clears the message.
    await page.locator("#connectInput").pressSequentially("x");
    await expect(error).toHaveText("");
    await expect(page.locator("#connectInput")).not.toHaveAttribute("aria-invalid", "true");
    expect(requests).toEqual([]);
    expect(await page.evaluate(() => document.body.innerText)).not.toContain(shortKey);
    expect(consoleLines.join("\n")).not.toContain(shortKey);
    expect(await page.evaluate(() => localStorage.getItem("kk.sync"))).toBeNull();
    // Closing the sheet clears the field.
    await page.keyboard.press("Escape");
    await expect(page.locator("#connectDialog")).toHaveJSProperty("open", false);
    await expect(page.locator("#connectInput")).toHaveValue("");
    await context.close();
  });

  test("a well-formed but unknown key: 'Link ungültig', still unconnected, the key shown nowhere", async ({ browser }) => {
    const { context, page, consoleLines } = await newDevice(browser);
    const unknown = "Zz_-".repeat(10) + "Q9x";
    await connectWith(page, `https://derherrfeldmann.github.io/Kids-Kalender/#k=${unknown}`);
    await expect(page.locator("#infoDialog")).toHaveJSProperty("open", true);
    await expect(page.locator("#infoDialogTitle")).toHaveText("Link ungültig");
    await expect(page.locator("#infoDialogText")).toHaveText("Lass dir von den Eltern einen neuen Link schicken.");
    await expect(page.locator("#infoDialogDetail")).toBeHidden();
    expect(await page.evaluate(() => document.body.innerText)).not.toContain(unknown);
    expect(consoleLines.join("\n")).not.toContain(unknown);
    await page.click('#infoDialog button[value="ok"]');
    // The sheet stays, with the text, so it can be corrected.
    await expect(page.locator("#connectDialog")).toHaveJSProperty("open", true);
    expect(await page.evaluate(() => syncEngine.isEnabled())).toBe(false);
    await expect(page.locator("#connectInput")).not.toHaveValue("");
    await context.close();
  });

  test("offline: 'Keine Verbindung', the field is kept, and Verbinden works once online", async ({ browser }) => {
    const { parentLink, a } = await parentA(browser);
    const { context, page } = await newDevice(browser);
    await page.route(`${API}/**`, (route) => route.abort("internetdisconnected"));
    await connectWith(page, parentLink);
    await expect(page.locator("#infoDialog")).toHaveJSProperty("open", true);
    await expect(page.locator("#infoDialogTitle")).toHaveText("Keine Verbindung");
    await expect(page.locator("#infoDialogText")).toHaveText("Tippe noch mal auf „Verbinden“, sobald du online bist.");
    await page.click('#infoDialog button[value="ok"]');
    await expect(page.locator("#connectDialog")).toHaveJSProperty("open", true);
    await expect(page.locator("#connectInput")).toHaveValue(parentLink);
    await page.unroute(`${API}/**`);
    await page.click("#connectSubmitBtn");
    await expectConnected(page, "write");
    await a.context.close();
    await context.close();
  });

  test("local entries: asks before replacing them (declining keeps everything); without entries no question", async ({ browser }) => {
    const { parentLink, a } = await parentA(browser);
    const withData = await newDevice(browser, { entries: { "2026-01-05": "p2" } });
    await connectWith(withData.page, parentLink);
    await expect(withData.page.locator("#confirmDialog")).toHaveJSProperty("open", true);
    await expect(withData.page.locator("#confirmDialogTitle")).toHaveText("Kalender öffnen?");
    await withData.page.click('#confirmDialog button[value="decline"]');
    await expect(withData.page.locator("#connectDialog")).toHaveJSProperty("open", true);
    expect(await withData.page.evaluate(() => [syncEngine.isEnabled(), state.entries["2026-01-05"]])).toEqual([false, "p2"]);
    await withData.page.click("#connectSubmitBtn");
    await withData.page.click('#confirmDialog button[value="accept"]');
    await expectConnected(withData.page, "write");
    expect(await withData.page.evaluate(() => state.entries["2026-01-05"] ?? null)).toBeNull();

    const empty = await newDevice(browser);
    await connectWith(empty.page, parentLink);
    await expectConnected(empty.page, "write");
    expect(await empty.page.evaluate(() => window.__opened)).not.toContain("confirmDialog");
    for (const d of [a, withData, empty]) await d.context.close();
  });

  test("Einfügen: reads the clipboard when allowed; denied or unavailable just focuses the field, no alert", async ({ browser }) => {
    const { parentLink, a } = await parentA(browser);
    for (const clipboard of ["denied", "unavailable"]) {
      const { context, page } = await newDevice(browser, { clipboard });
      await openConnectSheet(page);
      await page.click("#connectPasteBtn");
      await expect(page.locator("#connectInput")).toBeFocused();
      await expect(page.locator("#connectError")).toHaveText("");
      expect(await page.evaluate(() => window.__opened)).not.toContain("infoDialog");
      await context.close();
    }
    const { context, page } = await newDevice(browser, { clipboard: "granted" });
    await openConnectSheet(page);
    // Something that isn't a link: pasted, and said so right away.
    await page.evaluate(() => (window.__clipText = "Einkaufsliste"));
    await page.click("#connectPasteBtn");
    await expect(page.locator("#connectInput")).toHaveValue("Einkaufsliste");
    await expect(page.locator("#connectError")).toHaveText("Das ist kein gültiger Einladungslink. Kopiere den ganzen Link noch einmal.");
    await page.evaluate((l) => (window.__clipText = `${l}\n`), parentLink);
    await page.click("#connectPasteBtn");
    await expect(page.locator("#connectInput")).toHaveValue(parentLink);
    await expect(page.locator("#connectError")).toHaveText("");
    await page.click("#connectSubmitBtn");
    await expectConnected(page, "write");
    await a.context.close();
    await context.close();
  });

  test("Enter in the field connects", async ({ browser }) => {
    const { kidsLink, a } = await parentA(browser);
    const { context, page } = await newDevice(browser);
    await openConnectSheet(page);
    await page.fill("#connectInput", kidsLink);
    await page.locator("#connectInput").press("Enter");
    await expectConnected(page, "read");
    await a.context.close();
    await context.close();
  });

  test("a device whose link was reset gets the row back and reconnects with the new link", async ({ browser }) => {
    const { parentLink, a } = await parentA(browser);
    const { context, page } = await newDevice(browser);
    await connectWith(page, parentLink);
    await expectConnected(page, "write");
    // A resets the parents' link; B is locked out.
    await openSettings(a.page);
    await a.page.evaluate(() => (window.__shared = null));
    await a.page.click("#rotateParentLinkBtn");
    await a.page.click("#confirmAcceptBtn");
    await a.page.waitForFunction(() => window.__shared);
    const newLink = await a.page.evaluate(() => window.__shared.url);
    await page.evaluate(() => syncEngine.sync());
    await page.waitForFunction(() => syncEngine.status().state === "unauthorized");
    await expect(page.locator("#connectLinkBtn")).toBeVisible();
    await connectWith(page, newLink);
    await expect(page.locator("#confirmDialogTitle")).toHaveText("Wieder verbinden?");
    await page.click("#confirmAcceptBtn");
    await expectConnected(page, "write");
    expect(await page.evaluate(() => syncEngine.key())).toBe(keysOf(newLink).key);
    await a.context.close();
    await context.close();
  });

  test("in all 14 languages, at 320 and 390px, the nav bar's title never runs under Abbrechen or Verbinden", async ({ browser }) => {
    const LANGS = ["en", "de", "es", "fr", "it", "pt", "ru", "tr", "id", "ko", "ja", "zh-Hans", "hi", "ar"];
    const overlaps = [];
    const context = await browser.newContext({ viewport: { width: 320, height: 700 }, serviceWorkers: "block", reducedMotion: "reduce" });
    const page = await context.newPage();
    await page.goto("/index.html");
    await page.waitForSelector("#dayGrid .day-cell");
    await page.evaluate(() => document.getElementById("connectDialog").showModal());
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 700 });
      for (const lang of LANGS) {
        await page.evaluate((l) => I18n.setLanguage(l), lang);
        await page.waitForFunction((l) => document.documentElement.lang === l, lang);
        const r = await page.evaluate(() => {
          const box = (id) => document.getElementById(id).getBoundingClientRect();
          const [c, t, s] = ["connectCancelBtn", "connectDialogTitle", "connectSubmitBtn"].map(box);
          const apart = (a, b) => a.right <= b.left + 0.5 || b.right <= a.left + 0.5;
          return { cancel: apart(c, t), submit: apart(s, t), buttons: apart(c, s) };
        });
        if (!r.cancel || !r.submit || !r.buttons) overlaps.push(`${lang}@${width} ${JSON.stringify(r)}`);
      }
    }
    expect(overlaps).toEqual([]);
    await context.close();
  });

  test("Arabic: the sheet mirrors, the field stays left-to-right", async ({ browser }) => {
    const { context, page } = await newDevice(browser, { lang: "ar" });
    await page.click("#settingsBtn");
    await page.click("#connectLinkBtn");
    await expect(page.locator("#connectDialog")).toHaveJSProperty("open", true);
    const r = await page.evaluate(() => {
      const box = (id) => document.getElementById(id).getBoundingClientRect();
      const input = document.getElementById("connectInput");
      input.value = "https://example.org/#k=abc";
      return {
        dir: document.documentElement.dir,
        inputDir: getComputedStyle(input).direction,
        align: getComputedStyle(input).textAlign,
        submitLeft: box("connectSubmitBtn").right < box("connectDialogTitle").left,
        cancelRight: box("connectCancelBtn").left > box("connectDialogTitle").right,
      };
    });
    expect(r).toEqual({ dir: "rtl", inputDir: "ltr", align: expect.stringMatching(/^(left|start)$/), submitLeft: true, cancelRight: true });
    await context.close();
  });
});

test.describe("Eltern-/Kinder-Link kopieren", () => {
  test("each invite row has a copy row under it that puts the exact link into the clipboard, with a quiet notice", async ({ browser }) => {
    const { a } = await parentA(browser);
    const page = a.page;
    await openSettings(page);
    await expect(page.locator("#syncParentActions .row")).toHaveText([
      "Elternteil einladen",
      "Eltern-Link kopieren",
      "Kind einladen (nur ansehen)",
      "Kinder-Link kopieren",
    ]);
    const expected = await page.evaluate(() => ({
      parent: KKSync.buildLink(location.origin + location.pathname, { key: syncEngine.key(), readKey: syncEngine.readKey() }),
      kids: KKSync.buildLink(location.origin + location.pathname, { key: syncEngine.readKey() }),
    }));
    await page.evaluate(() => (window.__copied = []));
    await page.click("#copyParentLinkBtn");
    await expect(page.locator("#syncStatus")).toHaveText("Link kopiert – zum Verschicken einfügen.");
    await page.click("#copyKidsLinkBtn");
    expect(await page.evaluate(() => window.__copied)).toEqual([expected.parent, expected.kids]);
    // Quiet: no alert, no share sheet.
    expect(await page.evaluate(() => window.__opened.filter((id) => id !== "settingsDialog"))).toEqual([]);
    await a.context.close();
  });

  test("copy refused by the browser: the link is shown to copy by hand", async ({ browser }) => {
    const { a } = await parentA(browser);
    await a.page.evaluate(() => {
      navigator.clipboard.writeText = async () => {
        throw new DOMException("no", "NotAllowedError");
      };
    });
    await openSettings(a.page);
    await a.page.click("#copyParentLinkBtn");
    await expect(a.page.locator("#infoDialogTitle")).toHaveText("Link kopieren");
    await expect(a.page.locator("#infoDialogDetail")).toHaveText(/#k=[\w-]{43}&r=[\w-]{43}$/);
    await a.context.close();
  });
});

test.describe("first-launch tip in the installed app", () => {
  test("installed, not connected: the tip shows above the summary (instead of the notes tip) and its button opens the sheet", { tag: "@ios" }, async ({ browser }) => {
    const { context, page } = await newDevice(browser, { standalone: true });
    const hint = page.locator("#connectHint");
    await expect(hint).toBeVisible();
    await expect(hint.locator(".tip-title")).toHaveText("Schon einen gemeinsamen Kalender?");
    await expect(hint.locator(".tip-text")).toHaveText("Verbinde diese App mit deinem Link: Einstellungen → Mit Einladungslink verbinden.");
    await expect(page.locator("#notesHint")).toBeHidden();
    const order = await page.evaluate(() => {
      const r = (id) => document.getElementById(id).getBoundingClientRect();
      // Under the month; before the summary card (hidden while nothing is assigned).
      const hint = document.getElementById("connectHint");
      return r("calendarCard").bottom <= r("connectHint").top && Boolean(hint.compareDocumentPosition(document.getElementById("summaryCard")) & Node.DOCUMENT_POSITION_FOLLOWING);
    });
    expect(order).toBe(true);
    await page.click("#connectHintBtn");
    await expect(page.locator("#connectDialog")).toHaveJSProperty("open", true);
    await expect(page.locator("#settingsDialog")).toHaveJSProperty("open", false);
    await page.keyboard.press("Escape");
    await expect(page.locator("#connectHintBtn")).toBeFocused();
    await context.close();
  });

  test("dismissing hides it for good (device-local key), the notes tip comes back", async ({ browser }) => {
    const { context, page } = await newDevice(browser, { standalone: true });
    await page.click("#connectHintDismiss");
    await expect(page.locator("#connectHint")).toBeHidden();
    await expect(page.locator("#notesHint")).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem("kk.connectHint.dismissed"))).toBe("1");
    // Focus doesn't fall to <body>.
    expect(await page.evaluate(() => document.activeElement !== document.body)).toBe(true);
    await page.reload();
    await page.waitForSelector("#dayGrid .day-cell");
    await expect(page.locator("#connectHint")).toBeHidden();
    await context.close();
  });

  test("connecting from the tip hides it, also after disconnecting again", async ({ browser }) => {
    const { parentLink, a } = await parentA(browser);
    const { context, page } = await newDevice(browser, { standalone: true });
    await page.click("#connectHintBtn");
    await page.fill("#connectInput", parentLink);
    await page.click("#connectSubmitBtn");
    await page.waitForFunction(() => syncEngine.role() === "write" && syncEngine.lastSyncAt());
    await expect(page.locator("#connectDialog")).toHaveJSProperty("open", false);
    await expect(page.locator("#connectHint")).toBeHidden();
    // Installed: the reminder switch can be used now.
    await openSettings(page);
    await page.click("#syncLeaveBtn");
    await page.click("#confirmAcceptBtn");
    await expect(page.locator("#connectLinkBtn")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator("#connectHint")).toBeHidden();
    await a.context.close();
    await context.close();
  });

  test("never in a normal browser tab, nor on a connected (or read-only) installed app", async ({ browser }) => {
    const tab = await newDevice(browser);
    await expect(tab.page.locator("#connectHint")).toBeHidden();
    await expect(tab.page.locator("#notesHint")).toBeVisible();
    const { kidsLink, a } = await parentA(browser);
    const kid = await newDevice(browser, { standalone: true, url: kidsLink });
    await kid.page.waitForFunction(() => syncEngine.role() === "read");
    await expect(kid.page.locator("#connectHint")).toBeHidden();
    await expect(a.page.locator("#connectHint")).toBeHidden();
    for (const d of [tab, kid, a]) await d.context.close();
  });

  test("the settings footer says the Home Screen app has its own storage, only while not connected", async ({ browser }) => {
    const { context, page } = await newDevice(browser);
    await openSettings(page);
    await expect(page.locator("#connectStorageHint")).toHaveText(
      "Die App vom Home-Bildschirm hat einen eigenen Speicher – verbinde sie dort mit deinem Link."
    );
    await page.click("#syncCreateBtn");
    await expect(page.locator("#syncParentActions")).toBeVisible();
    await expect(page.locator("#connectStorageHint")).toBeHidden();
    await context.close();
  });
});
