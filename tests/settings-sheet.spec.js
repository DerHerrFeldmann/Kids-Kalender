// Einstellungen as an iOS sheet: slides up from the bottom, a navigation bar
// with the title centred and "Fertig" top right (everything saves
// immediately, so there is no big button at the bottom), and an inset
// grouped list whose groups depend on the device's role.
const { test, expect } = require("@playwright/test");

const { API_BASE: API } = require("./support/env");

test.use({ serviceWorkers: "block", viewport: { width: 390, height: 844 } });

async function newDevice(browser, { url = "/index.html", colorScheme = "light", standalone = false, settings } = {}) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    serviceWorkers: "block",
    colorScheme,
  });
  await context.addInitScript(
    ({ api, standalone, settings }) => {
      window.KK_API_BASE = api;
      navigator.share = async (data) => {
        window.__shared = data;
      };
      if (standalone) Object.defineProperty(navigator, "standalone", { value: true });
      if (settings && !localStorage.getItem("kk.settings")) localStorage.setItem("kk.settings", JSON.stringify(settings));
    },
    { api: API, standalone, settings }
  );
  const page = await context.newPage();
  const dialogs = [];
  page.on("dialog", (d) => {
    dialogs.push(d.message());
    d.dismiss();
  });
  await page.goto(url, { waitUntil: "load" });
  await page.waitForFunction(() => document.getElementById("dayGrid").children.length > 0);
  return { context, page, dialogs };
}

async function openSheet(page) {
  await page.click("#settingsBtn");
  await page.waitForSelector("#settingsDialog[open]");
  // Let the slide-up finish before measuring positions.
  await page.waitForFunction(() => document.getElementById("settingsDialog").getAnimations().length === 0);
}

async function createCalendar(page) {
  await openSheet(page);
  await page.click("#syncCreateBtn");
  await expect(page.locator("#syncParentActions")).toBeVisible();
  await page.waitForFunction(() => syncEngine.status().state === "idle" && syncEngine.lastSyncAt());
}

// Visible groups as { header, rows } in order; rows are the visible row texts.
function structure(page) {
  return page.evaluate(() =>
    [...document.querySelectorAll("#settingsDialog .group")]
      .filter((g) => g.offsetParent !== null)
      .map((g) => ({
        header: g.querySelector(".group-header")?.textContent ?? null,
        rows: [...g.querySelectorAll(".row")]
          .filter((r) => r.offsetParent !== null && r.getBoundingClientRect().height > 1)
          .map((r) => r.textContent.replace(/\s+/g, " ").trim()),
      }))
  );
}

function luminance(rgb) {
  const [r, g, b] = rgb.match(/[\d.]+/g).slice(0, 3).map(Number).map((c) => c / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a, b) => {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};

test("the sheet has a navigation bar: title centred, bold tinted 'Fertig' top right", { tag: "@ios" }, async ({ browser }) => {
  const { context, page } = await newDevice(browser);
  await openSheet(page);
  const r = await page.evaluate(() => {
    const d = document.getElementById("settingsDialog").getBoundingClientRect();
    const title = document.getElementById("settingsDialogTitle").getBoundingClientRect();
    const done = document.getElementById("settingsDoneBtn");
    const b = done.getBoundingClientRect();
    const cs = getComputedStyle(done);
    const probe = document.createElement("span");
    probe.style.color = "var(--tint)";
    document.body.append(probe);
    const tint = getComputedStyle(probe).color;
    probe.remove();
    return {
      titleCentre: title.left + title.width / 2 - (d.left + d.width / 2),
      doneRightGap: d.right - b.right,
      doneTopGap: b.top - d.top,
      titleTop: title.top - d.top,
      doneH: b.height,
      text: done.textContent,
      type: done.type,
      weight: cs.fontWeight,
      color: cs.color,
      tint,
      bg: cs.backgroundColor,
      sheetBottom: d.bottom,
      sheetH: d.height,
      vh: innerHeight,
    };
  });
  expect(Math.abs(r.titleCentre)).toBeLessThan(1);
  expect(r.doneRightGap).toBeLessThanOrEqual(24);
  expect(r.doneTopGap).toBeLessThan(r.titleTop + 20);
  expect(r.doneH).toBeGreaterThanOrEqual(44);
  expect(r).toMatchObject({ text: "Fertig", type: "submit", weight: "600", bg: "rgba(0, 0, 0, 0)" });
  expect(r.color).toBe(r.tint);
  // A bottom sheet: flush with the bottom edge, about 92% tall.
  expect(Math.abs(r.sheetBottom - r.vh)).toBeLessThan(1);
  expect(r.sheetH / r.vh).toBeGreaterThan(0.9);
  expect(r.sheetH / r.vh).toBeLessThan(0.94);
  await context.close();
});

test("'Fertig' closes the sheet and the big bottom button is gone", { tag: "@ios" }, async ({ browser }) => {
  const { context, page } = await newDevice(browser);
  await openSheet(page);
  const buttons = await page.evaluate(() =>
    [...document.querySelectorAll('#settingsDialog button[type="submit"], #settingsDialog .primary-btn')].map((b) => b.id)
  );
  expect(buttons).toEqual(["settingsDoneBtn"]);
  await page.click("#settingsDoneBtn");
  await expect(page.locator("#settingsDialog")).toHaveJSProperty("open", false);
  await context.close();
});

test("Escape and a tap on the dimmed backdrop close the sheet", { tag: "@ios" }, async ({ browser }) => {
  const { context, page } = await newDevice(browser);
  await openSheet(page);
  await page.keyboard.press("Escape");
  await expect(page.locator("#settingsDialog")).toHaveJSProperty("open", false);
  await openSheet(page);
  await page.mouse.click(195, 20); // above the sheet's top edge
  await expect(page.locator("#settingsDialog")).toHaveJSProperty("open", false);
  // A tap inside the sheet (on a header) does not close it.
  await openSheet(page);
  await page.locator("#personsHeader").click();
  await expect(page.locator("#settingsDialog")).toHaveJSProperty("open", true);
  await context.close();
});

test("slides up, but not with reduced motion", async ({ browser }) => {
  const { context, page } = await newDevice(browser);
  await page.click("#settingsBtn");
  expect(await page.locator("#settingsDialog").evaluate((d) => getComputedStyle(d).animationName)).toBe("sheet-up");
  await page.keyboard.press("Escape");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.click("#settingsBtn");
  const r = await page.locator("#settingsDialog").evaluate((d) => ({
    name: getComputedStyle(d).animationName,
    running: d.getAnimations().length,
    backdrop: getComputedStyle(d, "::backdrop").animationName,
  }));
  expect(r).toEqual({ name: "none", running: 0, backdrop: "none" });
  await context.close();
});

test("parent without an online calendar: groups and rows", { tag: "@ios" }, async ({ browser }) => {
  const { context, page } = await newDevice(browser);
  await openSheet(page);
  expect(await structure(page)).toEqual([
    { header: "Personen", rows: ["", ""] },
    { header: "Gemeinsamer Kalender", rows: ["Gemeinsamen Kalender einrichten", "Mit Einladungslink verbinden…"] },
    { header: "Erinnerung", rows: ["Erinnerung vor dem Wechsel"] },
    // Sprache (tests/i18n.spec.js): a header-less row with the current language.
    // Datenschutz: a nav row under it that opens the privacy sheet.
    { header: null, rows: ["Sprache Deutsch", "Datenschutz"] },
    { header: "Darstellung", rows: ["Barrierefreiheit-Hilfen"] },
    { header: "Datensicherung", rows: ["Sicherung exportieren…", "Aus Sicherung wiederherstellen…"] },
  ]);
  // The setup row is tinted like a link, not a filled button.
  const c = await page.evaluate(() => {
    const probe = document.createElement("span");
    probe.style.color = "var(--tint)";
    document.body.append(probe);
    const tint = getComputedStyle(probe).color;
    probe.remove();
    return { tint, row: getComputedStyle(document.getElementById("syncCreateBtn")).color };
  });
  expect(c.row).toBe(c.tint);
  await context.close();
});

test("personen rows: color circle and inline name field with accessible names", { tag: "@ios" }, async ({ browser }) => {
  const { context, page } = await newDevice(browser);
  await openSheet(page);
  for (const n of [1, 2]) {
    await expect(page.getByRole("textbox", { name: `Name Person ${n}` })).toBeVisible();
    await expect(page.getByLabel(`Farbe Person ${n}`)).toBeVisible();
  }
  const r = await page.evaluate(() => {
    const name = document.getElementById("p1NameInput");
    const color = document.getElementById("p1ColorInput");
    return {
      font: parseFloat(getComputedStyle(name).fontSize),
      sameRow: name.parentElement === color.parentElement,
      colorFirst: color.getBoundingClientRect().right <= name.getBoundingClientRect().left,
      labels: document.querySelectorAll("#settingsDialog .group-label").length,
    };
  });
  // >= 16px keeps iOS from zooming into the field on focus.
  expect(r.font).toBeGreaterThanOrEqual(16);
  expect(r).toMatchObject({ sameRow: true, colorFirst: true, labels: 0 });
  await context.close();
});

test("every row and control in the sheet is at least 44px tall", { tag: "@ios" }, async ({ browser }) => {
  const { context, page } = await newDevice(browser);
  await createCalendar(page);
  const small = await page.evaluate(() =>
    [...document.querySelectorAll('#settingsDialog .row, #settingsDialog input[type="color"], #settingsDoneBtn')]
      .filter((e) => e.offsetParent !== null && e.getBoundingClientRect().height > 1)
      .map((e) => [e.id || e.textContent.trim(), e.getBoundingClientRect().height])
      .filter(([, h]) => h < 44)
  );
  expect(small).toEqual([]);
  await context.close();
});

test("parent with an online calendar: role, sync status, invites, Kinder-Link and trennen", async ({ browser }) => {
  const { context, page } = await newDevice(browser);
  await createCalendar(page);
  await page.evaluate(() => setSyncNotice(""));
  const s = await structure(page);
  expect(s.map((g) => g.header)).toEqual([
    "Personen",
    "Gemeinsamer Kalender",
    "Erinnerung",
    null,
    "Darstellung",
    "Datensicherung",
    null,
    null,
  ]);
  const cal = s[1].rows;
  expect(cal[0]).toBe("Rolle Elternteil");
  expect(cal[1]).toMatch(/^Synchronisiert \d\d:\d\d$/);
  expect(cal.slice(2)).toEqual(["Elternteil einladen", "Eltern-Link kopieren", "Kind einladen (nur ansehen)", "Kinder-Link kopieren"]);
  expect(s[6].rows).toEqual(["Kinder-Link zurücksetzen…", "Eltern-Link zurücksetzen…"]);
  expect(s[7].rows).toEqual(["Gemeinsamen Kalender löschen…", "Auf diesem iPhone trennen"]);
  await expect(page.locator("#syncHint")).toHaveText(
    "Schick dem anderen Elternteil den Einladungslink. Der Zugriff steckt nur in den Links: Hat ihn kein Eltern-Gerät mehr, lässt er sich nicht wiederherstellen – heb die Nachricht also auf."
  );
  await expect(page.locator("#syncKeyActions .group-footer")).toHaveText("Alte Links funktionieren danach nicht mehr.");
  // Both destructive rows are red.
  await expect(page.locator("#syncDeleteBtn")).toHaveClass(/destructive/);
  // The invite rows carry a share glyph.
  await expect(page.locator("#shareParentLinkBtn svg")).toBeVisible();
  await expect(page.locator("#shareKidsLinkBtn svg")).toBeVisible();
  await context.close();
});

test("the sync status row is a live region written only when its text changes", async ({ browser }) => {
  const { context, page } = await newDevice(browser);
  await createCalendar(page);
  await page.evaluate(() => setSyncNotice(""));
  const status = page.locator("#syncStatus");
  await expect(status).toHaveAttribute("role", "status");
  await expect(status.locator(".row-label")).toHaveText("Synchronisiert");
  const writes = await page.evaluate(async () => {
    let n = 0;
    const obs = new MutationObserver((m) => (n += m.length));
    obs.observe(document.getElementById("syncStatus"), { childList: true, subtree: true, characterData: true });
    updateSyncUi();
    updateSyncUi();
    await new Promise((r) => setTimeout(r, 0));
    obs.disconnect();
    return n;
  });
  expect(writes).toBe(0);
  await context.close();
});

test("a kid sees no Personen, Datensicherung or Kinder-Link groups", { tag: "@ios" }, async ({ browser }) => {
  const parent = await newDevice(browser);
  await createCalendar(parent.page);
  await parent.page.evaluate(() => (window.__shared = null));
  await parent.page.click("#shareKidsLinkBtn");
  await parent.page.waitForFunction(() => window.__shared);
  const kidsLink = await parent.page.evaluate(() => window.__shared.url);
  const kid = await newDevice(browser, { url: kidsLink });
  await kid.page.waitForFunction(() => syncEngine.role() === "read" && syncEngine.lastSyncAt());
  await openSheet(kid.page);
  const s = await structure(kid.page);
  expect(s.map((g) => g.header)).toEqual(["Gemeinsamer Kalender", "Erinnerung", null, "Darstellung", null]);
  expect(s[0].rows[0]).toBe("Rolle Kind (nur ansehen)");
  expect(s[0].rows[1]).toMatch(/^Synchronisiert \d\d:\d\d$/);
  expect(s[0].rows).toHaveLength(2);
  // Only parents can delete the shared calendar.
  expect(s[4].rows).toEqual(["Auf diesem iPhone trennen"]);
  await expect(kid.page.locator("#syncDeleteBtn")).toBeHidden();
  await expect(kid.page.locator("#personsGroup")).toBeHidden();
  await expect(kid.page.locator("#backupGroup")).toBeHidden();
  await expect(kid.page.locator("#syncKeyActions")).toBeHidden();
  // The first visible group starts right under the navigation bar.
  const gap = await kid.page.evaluate(() => {
    const body = document.querySelector("#settingsDialog .sheet-body").getBoundingClientRect();
    return document.getElementById("syncHeader").getBoundingClientRect().top - body.top;
  });
  expect(gap).toBeLessThan(16);
  await parent.context.close();
  await kid.context.close();
});

test("the reminder switch is disabled with the reason as its footer", async ({ browser }) => {
  const { context, page, dialogs } = await newDevice(browser);
  await openSheet(page);
  const toggle = page.getByRole("switch", { name: "Erinnerung vor dem Wechsel" });
  await expect(toggle).toBeDisabled();
  await expect(page.locator("#notificationsHint")).toHaveText(
    "Geht erst mit einem gemeinsamen Kalender. Am Vortag und als Zahl auf dem App-Icon. Nur vom Home-Bildschirm aus."
  );
  // Online, but in a Safari tab: still off, now because of the home screen.
  await page.click("#syncCreateBtn");
  await page.waitForFunction(() => syncEngine.isEnabled());
  await expect(toggle).toBeDisabled();
  await expect(page.locator("#notificationsHint")).toHaveText(
    "Am Vortag und als Zahl auf dem App-Icon. Öffne die App dafür vom Home-Bildschirm."
  );
  expect(dialogs).toEqual([]);
  // It sits right under the calendar group.
  const order = await page.evaluate(() =>
    [...document.querySelectorAll("#settingsDialog .group-header")].map((h) => h.textContent)
  );
  expect(order.indexOf("Erinnerung")).toBe(order.indexOf("Gemeinsamer Kalender") + 1);
  await context.close();
});

test("from the home screen with an online calendar the reminder switch is enabled", async ({ browser }) => {
  const { context, page } = await newDevice(browser, { standalone: true });
  await createCalendar(page);
  const toggle = page.getByRole("switch", { name: "Erinnerung vor dem Wechsel" });
  await expect(toggle).toBeEnabled();
  await expect(toggle).not.toBeChecked();
  await expect(page.locator("#notificationsHint")).toHaveText(
    "Am Vortag und als Zahl auf dem App-Icon. Nur vom Home-Bildschirm aus."
  );
  await context.close();
});

for (const colorScheme of ["light", "dark"]) {
  test(`the red 'trennen' row is the last element, centred, >= 4.5:1 (${colorScheme})`, async ({ browser }) => {
    const { context, page } = await newDevice(browser, { colorScheme });
    await createCalendar(page);
    await page.evaluate(() => {
      const b = document.querySelector("#settingsDialog .sheet-body");
      b.scrollTop = b.scrollHeight;
    });
    const r = await page.evaluate(() => {
      const btn = document.getElementById("syncLeaveBtn");
      const card = btn.closest(".group-card");
      const groups = [...document.querySelectorAll("#settingsDialog .group")].filter((g) => g.offsetParent !== null);
      const focusables = [...document.querySelectorAll("#settingsDialog button, #settingsDialog input")].filter(
        (e) => e.offsetParent !== null
      );
      const b = btn.getBoundingClientRect();
      const c = card.getBoundingClientRect();
      const probe = document.createElement("span");
      probe.style.color = "var(--danger)";
      document.body.append(probe);
      const danger = getComputedStyle(probe).color;
      probe.remove();
      return {
        lastGroup: groups.at(-1) === btn.closest(".group"),
        lastFocusable: focusables.at(-1) === btn,
        centred: Math.abs(b.left + b.width / 2 - (c.left + c.width / 2)) < 1 && getComputedStyle(btn).justifyContent === "center",
        color: getComputedStyle(btn).color,
        danger,
        bg: getComputedStyle(card).backgroundColor,
      };
    });
    expect(r).toMatchObject({ lastGroup: true, lastFocusable: true, centred: true });
    expect(r.color).toBe(r.danger);
    expect(contrast(r.color, r.bg)).toBeGreaterThanOrEqual(4.5);
    await context.close();
  });
}

test("320px with two 20-character names: no horizontal scrolling", { tag: "@ios" }, async ({ browser }) => {
  const { context, page } = await newDevice(browser, {
    settings: { p1Name: "Alexandra-Charlotte!", p2Name: "Maximilian-Benedikt!" },
  });
  await page.setViewportSize({ width: 320, height: 640 });
  await openSheet(page);
  await expect(page.locator("#p1NameInput")).toHaveValue("Alexandra-Charlotte!");
  const r = await page.evaluate(() => {
    const body = document.querySelector("#settingsDialog .sheet-body");
    const d = document.getElementById("settingsDialog");
    return {
      body: body.scrollWidth - body.clientWidth,
      dialog: d.scrollWidth - d.clientWidth,
      doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      nameRight: document.getElementById("p1NameInput").getBoundingClientRect().right,
      vw: innerWidth,
    };
  });
  expect(r.body).toBeLessThanOrEqual(0);
  expect(r.dialog).toBeLessThanOrEqual(0);
  expect(r.doc).toBeLessThanOrEqual(0);
  expect(r.nameRight).toBeLessThanOrEqual(r.vw);
  await context.close();
});
