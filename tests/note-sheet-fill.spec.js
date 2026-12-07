// The note editor: a multi-line field that fills the sheet (it used to be a
// one-line input in a tall, empty sheet), kept above the iPhone keyboard by
// sizing the sheet to the visual viewport, with the server's 200-character
// limit, a counter near that limit, line breaks, and Cmd/Ctrl+Enter to save.
const { test, expect } = require("@playwright/test");

test.use({ serviceWorkers: "block", viewport: { width: 390, height: 844 } });

/**
 * Seeds storage once per context. `fakeViewport` installs a stand-in
 * window.visualViewport whose height/offsetTop the test sets through
 * window.__setViewport(height, offsetTop) — the way iOS reports the soft
 * keyboard (Chromium's own visualViewport always equals the window here).
 */
async function open(page, { notes = {}, entries, lang, fakeViewport = false } = {}) {
  await page.clock.setFixedTime(new Date("2026-08-12T12:00:00"));
  await page.emulateMedia({ reducedMotion: "reduce" }); // no slide-up mid-measure
  await page.addInitScript(
    ({ notes, entries, lang, fakeViewport }) => {
      if (fakeViewport) {
        const vv = new EventTarget();
        let height = innerHeight;
        let offsetTop = 0;
        window.__vvListeners = 0;
        const add = vv.addEventListener.bind(vv);
        const remove = vv.removeEventListener.bind(vv);
        vv.addEventListener = (...args) => {
          window.__vvListeners++;
          add(...args);
        };
        vv.removeEventListener = (...args) => {
          window.__vvListeners--;
          remove(...args);
        };
        Object.defineProperties(vv, {
          height: { get: () => height },
          offsetTop: { get: () => offsetTop },
          width: { get: () => innerWidth },
          offsetLeft: { get: () => 0 },
          scale: { get: () => 1 },
        });
        Object.defineProperty(window, "visualViewport", { configurable: true, value: vv });
        window.__setViewport = (h, top = 0) => {
          height = h;
          offsetTop = top;
          vv.dispatchEvent(new Event("resize"));
        };
      }
      if (sessionStorage.seeded) return;
      sessionStorage.seeded = "1";
      localStorage.setItem("kk.notes", JSON.stringify(notes));
      if (entries) localStorage.setItem("kk.entries", JSON.stringify(entries));
      if (lang) localStorage.setItem("kk.lang", lang);
    },
    { notes, entries, lang, fakeViewport }
  );
  await page.goto("/index.html");
  await page.waitForSelector("#dayGrid .day-cell");
}

const box = (page, sel) => page.locator(sel).boundingBox();

async function openNote(page, y, m, d) {
  await page.evaluate(([y, m, d]) => openNoteDialog(new Date(y, m, d)), [y, m, d]);
  await expect(page.locator("#noteDialog")).toHaveJSProperty("open", true);
}

function setReadOnly(page) {
  return page.evaluate(() => {
    syncEngine.isEnabled = () => true;
    syncEngine.role = () => "read";
    syncEngine.isReadOnly = () => syncEngine.isEnabled() && syncEngine.role() === "read";
  });
}

test("the field is a multi-line textarea that fills the sheet", { tag: "@ios" }, async ({ page }) => {
  await open(page);
  await openNote(page, 2026, 7, 20);
  const field = page.locator("#noteInput");
  await expect(field).toBeFocused();
  expect(await field.evaluate((el) => el.tagName)).toBe("TEXTAREA");
  await expect(field).toHaveAttribute("autocomplete", "off");
  await expect(field).toHaveAttribute("autocapitalize", "sentences");
  await expect(field).toHaveAttribute("spellcheck", "true");
  await expect(field).toHaveAttribute("enterkeyhint", "enter");
  await expect(field).toHaveAttribute("placeholder", "z. B. Kinderarzt 15 Uhr");
  await expect(page.getByRole("textbox", { name: "Notiz" })).toBeVisible();
  const style = await field.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { font: parseFloat(cs.fontSize), resize: cs.resize, padTop: parseFloat(cs.paddingTop), padStart: parseFloat(cs.paddingInlineStart) };
  });
  expect(style.font).toBeGreaterThanOrEqual(16); // iOS zooms into smaller fields
  expect(style.resize).toBe("none");
  expect(style.padTop).toBeGreaterThanOrEqual(8);
  expect(style.padStart).toBeGreaterThanOrEqual(12);

  const sheet = await box(page, "#noteDialog");
  const ta = await box(page, "#noteInput");
  expect(ta.height).toBeGreaterThanOrEqual(sheet.height * 0.4);
  expect(ta.y + ta.height).toBeLessThanOrEqual(sheet.y + sheet.height);
  expect(ta.y + ta.height).toBeLessThanOrEqual(844);
  // The text starts at the top: one typed line sits in the field's first line.
  await page.keyboard.type("Zoo");
  const caretTop = await field.evaluate((el) => el.getBoundingClientRect().top + parseFloat(getComputedStyle(el).paddingTop));
  expect(caretTop - ta.y).toBeLessThan(24);
  // Without a note there is no delete row: the card runs down to the bottom
  // padding (one safe-area clearance, not a second empty band).
  await expect(page.locator("#noteDeleteGroup")).toBeHidden();
  const body = await box(page, "#noteDialog .sheet-body");
  expect(body.y + body.height - (ta.y + ta.height)).toBeLessThan(64);
});

test("with a note the red delete row sits below the card, on screen", { tag: "@ios" }, async ({ page }) => {
  await open(page, { notes: { "2026-08-05": "Zahnarzt" } });
  await openNote(page, 2026, 7, 5);
  const card = await box(page, "#noteDialog .note-card");
  const del = await box(page, "#noteDeleteBtn");
  const sheet = await box(page, "#noteDialog");
  await expect(page.locator("#noteDeleteBtn")).toBeVisible();
  expect(del.y).toBeGreaterThanOrEqual(card.y + card.height);
  expect(del.y + del.height).toBeLessThanOrEqual(sheet.y + sheet.height);
  expect(card.height).toBeGreaterThanOrEqual(sheet.height * 0.4);
});

test.describe("320x568 with the keyboard up", () => {
  test.use({ viewport: { width: 320, height: 568 } });

  test("the sheet shrinks to the visible area: nav bar shown, field above the keyboard, delete reachable", async ({ page }) => {
    await open(page, { notes: { "2026-08-05": "Zahnarzt" }, fakeViewport: true });
    const before = await page.evaluate(() => window.__vvListeners);
    await openNote(page, 2026, 7, 5);
    // An iPhone SE keyboard with the suggestion bar: ~260px.
    const keyboardTop = 568 - 260;
    await page.evaluate((h) => window.__setViewport(h, 0), keyboardTop);
    await expect.poll(async () => {
      const ta = await box(page, "#noteInput");
      return ta.y + ta.height;
    }).toBeLessThanOrEqual(keyboardTop);
    const save = await box(page, '#noteDialog button[value="save"]');
    expect(save.y).toBeGreaterThanOrEqual(0);
    await expect(page.locator('#noteDialog button[value="save"]')).toBeInViewport();
    const ta = await box(page, "#noteInput");
    expect(ta.height).toBeGreaterThanOrEqual(60);
    // The delete row may need a scroll of the sheet body, but then it is
    // above the keyboard too.
    await page.locator("#noteDeleteBtn").scrollIntoViewIfNeeded();
    const del = await box(page, "#noteDeleteBtn");
    expect(del.y + del.height).toBeLessThanOrEqual(keyboardTop + 1);
    expect(del.y).toBeGreaterThanOrEqual(0);

    // iOS scrolled the page to the focused field: the visible area starts lower.
    await page.evaluate((h) => window.__setViewport(h, 100), keyboardTop - 40);
    await expect.poll(async () => (await box(page, '#noteDialog button[value="save"]')).y).toBeGreaterThanOrEqual(100);
    const ta2 = await box(page, "#noteInput");
    expect(ta2.y + ta2.height).toBeLessThanOrEqual(100 + keyboardTop - 40);

    // Keyboard down again: the full-height sheet is back.
    await page.evaluate(() => window.__setViewport(568, 0));
    await expect.poll(async () => {
      const d = await box(page, "#noteDialog");
      return Math.round(d.y + d.height);
    }).toBe(568);

    // Closing removes the listeners and the variables. That happens in the
    // dialog's "close" handler, and the close event is queued as a task
    // after `open` already turned false -- so poll instead of reading once.
    await page.keyboard.press("Escape");
    await expect(page.locator("#noteDialog")).toHaveJSProperty("open", false);
    await expect.poll(() => page.evaluate(() => window.__vvListeners)).toBe(before);
    await expect
      .poll(() => page.evaluate(() => document.getElementById("noteDialog").style.getPropertyValue("--vvh")))
      .toBe("");
  });

  test("without visualViewport the sheet still opens full height", async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(window, "visualViewport", { configurable: true, value: undefined });
    });
    await open(page);
    await openNote(page, 2026, 7, 20);
    const d = await box(page, "#noteDialog");
    expect(Math.round(d.y + d.height)).toBe(568);
    const ta = await box(page, "#noteInput");
    expect(ta.height).toBeGreaterThanOrEqual(d.height * 0.4);
  });
});

test("maxlength is the server's 200 (one constant) and a counter shows from 160 characters", async ({ page }) => {
  await open(page);
  await openNote(page, 2026, 7, 20);
  await expect(page.locator("#noteInput")).toHaveAttribute("maxlength", "200");
  expect(await page.evaluate(() => SYNC_MAX_NOTE_LENGTH)).toBe(200);
  const counter = page.locator("#noteCounter");
  await expect(counter).toBeHidden();
  await page.fill("#noteInput", "a".repeat(159));
  await expect(counter).toBeHidden();
  await page.keyboard.type("b");
  await expect(counter).toBeVisible();
  await expect(counter).toHaveText("Noch 40 Zeichen");
  await page.fill("#noteInput", "a".repeat(199));
  await expect(counter).toHaveText("Noch 1 Zeichen");
  await page.keyboard.type("bcd"); // the browser stops at 200
  await expect(page.locator("#noteInput")).toHaveValue("a".repeat(199) + "b");
  await expect(counter).toHaveText("Noch 0 Zeichen");
  // The counter describes the field (read out with it) and opens fresh.
  expect(await page.locator("#noteInput").getAttribute("aria-describedby")).toContain("noteCounter");
  await page.keyboard.press("Escape");
  // Reopen only after the (asynchronous) close handler ran, or it would run
  // against the reopened sheet.
  await expect.poll(() => page.evaluate(() => stopNoteViewportTracking)).toBeNull();
  await openNote(page, 2026, 7, 21);
  await expect(counter).toBeHidden();
});

test("plain Enter adds a line; the line break survives saving and reopening; the day's label stays one line", { tag: "@ios" }, async ({ page }) => {
  await open(page);
  await openNote(page, 2026, 7, 20);
  await page.keyboard.type("Zoo");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Eis essen");
  await expect(page.locator("#noteDialog")).toHaveJSProperty("open", true);
  await expect(page.locator("#noteInput")).toHaveValue("Zoo\nEis essen");
  await page.click('#noteDialog button[value="save"]');
  await expect.poll(() => page.evaluate(() => state.notes["2026-08-20"])).toBe("Zoo\nEis essen");
  const label = await page.locator('[data-date="2026-08-20"]').getAttribute("aria-label");
  expect(label).not.toMatch(/[\r\n]/);
  expect(label).toContain("Zoo Eis essen");
  await openNote(page, 2026, 7, 20);
  await expect(page.locator("#noteInput")).toHaveValue("Zoo\nEis essen");
});

test("CRLF becomes LF and the text is trimmed on save", async ({ page }) => {
  await open(page);
  await openNote(page, 2026, 7, 20);
  await page.evaluate(() => {
    document.getElementById("noteInput").value = "  Zoo\r\nEis \r\n";
    document.getElementById("noteDialog").close("save");
  });
  await expect.poll(() => page.evaluate(() => state.notes["2026-08-20"])).toBe("Zoo\nEis");
});

for (const combo of ["Control+Enter", "Meta+Enter"]) {
  test(`${combo} saves`, async ({ page }) => {
    await open(page);
    await openNote(page, 2026, 7, 20);
    await page.keyboard.type("Zoo");
    await page.keyboard.press(combo);
    await expect(page.locator("#noteDialog")).toHaveJSProperty("open", false);
    await expect.poll(() => page.evaluate(() => state.notes["2026-08-20"])).toBe("Zoo");
  });
}

test("single-line places flatten line breaks: push handover note and conflict dialog", async ({ page }) => {
  await open(page, {
    entries: { "2026-08-12": "p1", "2026-08-13": "p2" },
    notes: { "2026-08-13": "Zoo\nEis essen" },
  });
  const payload = await page.evaluate(() => buildHandoverPayload());
  const handover = payload.find((h) => h.date === "2026-08-13");
  expect(handover.note).toBe("Zoo Eis essen");
  const text = await page.evaluate(() => describeSyncValue({ o: "p1", n: "Zoo\r\nEis essen" }));
  expect(text).not.toMatch(/[\r\n]/);
  expect(text).toContain("Zoo Eis essen");
});

test("a kid reads the note in the short sheet, with its line breaks", async ({ page }) => {
  await open(page, { notes: { "2026-08-05": "Zahnarzt\nEis essen" } });
  await setReadOnly(page);
  await openNote(page, 2026, 7, 5);
  const read = page.locator("#noteReadText");
  await expect(read).toBeVisible();
  await expect(page.locator("#noteInput")).toBeHidden();
  expect(await read.evaluate((el) => getComputedStyle(el).whiteSpace)).toBe("pre-wrap");
  expect(await read.evaluate((el) => el.innerText)).toBe("Zahnarzt\nEis essen");
  const lineHeight = await read.evaluate((el) => parseFloat(getComputedStyle(el).lineHeight));
  const r = await box(page, "#noteReadText");
  expect(r.height).toBeGreaterThan(lineHeight * 1.8);
  const d = await box(page, "#noteDialog");
  expect(d.height).toBeLessThan(844 * 0.4);
  await expect(page.locator("#noteCounter")).toBeHidden();
});

test("Arabic: the field follows the UI direction", { tag: "@ios" }, async ({ page }) => {
  await open(page, { lang: "ar", notes: { "2026-08-05": "x" } });
  await openNote(page, 2026, 7, 5);
  const s = await page.locator("#noteInput").evaluate((el) => ({
    dir: getComputedStyle(el).direction,
    align: getComputedStyle(el).textAlign,
  }));
  expect(s.dir).toBe("rtl");
  expect(["start", "right"]).toContain(s.align);
  const card = await box(page, "#noteDialog .note-card");
  const ta = await box(page, "#noteInput");
  expect(Math.abs(card.x + card.width - (ta.x + ta.width))).toBeLessThan(2);
  await expect(page.locator("#noteDeleteBtn")).toBeInViewport();
});
