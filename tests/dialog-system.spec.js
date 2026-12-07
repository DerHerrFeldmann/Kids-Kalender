// The dialog system: centred alerts (confirm, import, conflict, info), action
// sheets from the bottom (share, note delete, trennen) and the note sheet.
const { test, expect } = require("@playwright/test");
const { closeDialogAndSettle } = require("./support/dialogs");

test.use({ serviceWorkers: "block", viewport: { width: 390, height: 844 } });

const LONG_NAMES = { p1Name: "Alexandra-Charlotte!", p2Name: "Maximilian-Benedikt!" };

async function open(page, { notes = {}, settings } = {}) {
  await page.clock.setFixedTime(new Date("2026-08-12T12:00:00"));
  await page.addInitScript(
    ({ notes, settings }) => {
      if (sessionStorage.seeded) return;
      sessionStorage.seeded = "1";
      localStorage.setItem("kk.notes", JSON.stringify(notes));
      if (settings) localStorage.setItem("kk.settings", JSON.stringify({ p1Color: "#a3cf8f", p2Color: "#f7dd86", ...settings }));
    },
    { notes, settings }
  );
  await page.goto("/index.html");
  await page.waitForSelector("#dayGrid .day-cell");
}

const box = (page, sel) => page.locator(sel).boundingBox();
const settled = (page, sel) =>
  page.waitForFunction((s) => document.querySelector(s).getAnimations({ subtree: true }).length === 0, sel);

function luminance(rgb) {
  const [r, g, b] = rgb.map((v) => {
    v /= 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a, b) => {
  const rgb = (s) => s.match(/[\d.]+/g).slice(0, 3).map(Number);
  const [l1, l2] = [luminance(rgb(a)), luminance(rgb(b))].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
};

test.describe("alert", () => {
  test("270px wide, centred, bold centred title, hairline above side-by-side buttons", { tag: "@ios" }, async ({ page }) => {
    await open(page);
    await page.evaluate(() => {
      window.__p = askConfirm({ title: "Kalender öffnen?", text: "Wird ersetzt.", accept: "Öffnen", danger: true });
    });
    await settled(page, "#confirmDialog");
    const d = await box(page, "#confirmDialog");
    expect(Math.round(d.width)).toBe(270);
    expect(Math.abs(d.x + d.width / 2 - 195)).toBeLessThan(1);
    expect(Math.abs(d.y + d.height / 2 - 422)).toBeLessThan(2);
    const title = await page.locator("#confirmDialogTitle").evaluate((e) => {
      const cs = getComputedStyle(e);
      return { align: cs.textAlign, weight: Number(cs.fontWeight) };
    });
    expect(title.align).toBe("center");
    expect(title.weight).toBeGreaterThanOrEqual(600);
    const cancel = await box(page, '#confirmDialog button[value="decline"]');
    const accept = await box(page, "#confirmAcceptBtn");
    // Side by side: same row, Abbrechen on the left, a vertical hairline between.
    expect(Math.abs(cancel.y - accept.y)).toBeLessThan(1);
    expect(cancel.x).toBeLessThan(accept.x);
    const lines = await page.evaluate(() => {
      const c = getComputedStyle(document.querySelector('#confirmDialog button[value="decline"]'));
      const a = getComputedStyle(document.getElementById("confirmAcceptBtn"));
      return { top: parseFloat(a.borderTopWidth), between: parseFloat(c.borderRightWidth), bg: a.backgroundColor };
    });
    expect(lines.top).toBeGreaterThan(0);
    expect(lines.between).toBeGreaterThan(0);
    // Text buttons: no filled background of their own.
    expect(lines.bg).toBe(await page.locator("#confirmDialog").evaluate((e) => getComputedStyle(e).backgroundColor));
    // Destructive: Abbrechen is the bold one.
    expect(await page.locator('#confirmDialog button[value="decline"]').evaluate((e) => getComputedStyle(e).fontWeight)).toBe("600");
    await page.keyboard.press("Escape");
    expect(await page.evaluate(() => window.__p)).toBe(false);
  });

  test("a non-destructive action is the bold tinted button", async ({ page }) => {
    await open(page);
    await page.evaluate(() => {
      window.__p = askConfirm({ title: "Kinder-Link zurücksetzen?", text: "x", accept: "Zurücksetzen" });
    });
    const s = await page.evaluate(() => {
      const a = getComputedStyle(document.getElementById("confirmAcceptBtn"));
      const probe = document.createElement("i");
      probe.style.color = "var(--tint)";
      document.body.append(probe);
      const tint = getComputedStyle(probe).color;
      probe.remove();
      return { color: a.color, tint, weight: a.fontWeight };
    });
    expect(s.color).toBe(s.tint);
    expect(s.weight).toBe("600");
  });

  test("long labels and three-way choices stack, one full-width button per row", async ({ page }) => {
    await open(page);
    await page.evaluate(() => {
      window.__p = resolveSyncConflicts([{ key: "d:2026-08-14", mine: { o: "p1" }, theirs: { o: "p2" } }]);
    });
    await settled(page, "#conflictDialog");
    const d = await box(page, "#conflictDialog");
    const mine = await box(page, '#conflictDialog button[value="mine"]');
    const theirs = await box(page, '#conflictDialog button[value="theirs"]');
    expect(Math.abs(mine.x - theirs.x)).toBeLessThan(1);
    expect(theirs.y).toBeGreaterThan(mine.y);
    expect(Math.round(mine.width)).toBe(Math.round(d.width));
    // The deine/andere lines are a left-aligned list inside the centred message.
    const list = await page.locator("#conflictDialogText .dialog-list").evaluate((e) => getComputedStyle(e).textAlign);
    expect(list).toBe("left");
  });

  test("askInfo: one full-width OK button, Enter-free and Escape closes", { tag: "@ios" }, async ({ page }) => {
    await open(page);
    await page.evaluate(() => {
      window.__p = askInfo({ title: "Link ungültig", text: "Lass dir einen neuen Link schicken." });
    });
    await settled(page, "#infoDialog");
    const d = await box(page, "#infoDialog");
    const ok = await box(page, '#infoDialog button[value="ok"]');
    await expect(page.locator("#infoDialog button")).toHaveCount(1);
    await expect(page.locator("#infoDialog button")).toHaveText("OK");
    expect(Math.round(ok.width)).toBe(Math.round(d.width));
    await page.click('#infoDialog button[value="ok"]');
    expect(await page.evaluate(() => window.__p)).toBe("ok");
  });

  test("a restore asks with the red 'Ersetzen' alert", async ({ page }) => {
    await open(page);
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    const file = path.join(os.tmpdir(), `kk-alert-${Date.now()}.json`);
    fs.writeFileSync(file, JSON.stringify({ entries: {} }));
    await page.locator("#restoreInput").setInputFiles(file);
    await expect(page.locator("#confirmDialog")).toHaveJSProperty("open", true);
    await expect(page.locator("#confirmDialog")).toHaveClass(/\balert\b/);
    await expect(page.locator("#confirmAcceptBtn")).toHaveText("Ersetzen");
    await expect(page.locator("#confirmAcceptBtn")).toHaveClass(/danger/);
    fs.unlinkSync(file);
  });
});

test.describe("action sheet", () => {
  for (const reducedMotion of ["no-preference", "reduce"]) {
    test(`anchored at the bottom, Abbrechen separate and last (${reducedMotion})`, { tag: "@ios" }, async ({ page }) => {
      await page.emulateMedia({ reducedMotion });
      await open(page, { notes: { "2026-08-05": "Zahnarzt" } });
      await page.evaluate(() => openNoteDialog(new Date(2026, 7, 5)));
      await page.click("#noteDeleteBtn");
      await expect(page.locator("#confirmDialog")).toHaveClass(/action-sheet/);
      // The declared animation, not getAnimations(): a 350ms slide-up can
      // already be finished (and gone from getAnimations()) on a busy machine.
      const animation = await page.evaluate(() => getComputedStyle(document.getElementById("confirmDialog")).animationName);
      if (reducedMotion === "reduce") expect(animation).toBe("none");
      else expect(animation).toBe("sheet-up");
      await settled(page, "#confirmDialog");
      const d = await box(page, "#confirmDialog");
      expect(Math.abs(d.y + d.height - 844)).toBeLessThan(1);
      const accept = await box(page, "#confirmAcceptBtn");
      const cancel = await box(page, '#confirmDialog button[value="decline"]');
      // Separate card: a gap between the red row and Abbrechen, which is last.
      expect(cancel.y).toBeGreaterThanOrEqual(accept.y + accept.height + 4);
      expect(await page.locator('#confirmDialog button[value="decline"]').evaluate((b) => b === b.parentElement.lastElementChild)).toBe(true);
      await expect(page.locator("#confirmAcceptBtn")).toHaveText("Notiz löschen");
      await expect(page.locator("#confirmAcceptBtn")).toHaveClass(/danger/);
      await expect(page.locator('#confirmDialog button[value="decline"]')).toHaveText("Abbrechen");
      expect(await page.locator('#confirmDialog button[value="decline"]').evaluate((e) => getComputedStyle(e).fontWeight)).toBe("600");
    });
  }

  test("Escape and a backdrop tap cancel", { tag: "@ios" }, async ({ page }) => {
    await open(page);
    for (const how of ["escape", "backdrop"]) {
      await page.evaluate(() => {
        window.__p = askConfirm({ title: "t", text: "x", accept: "Trennen", danger: true, kind: "sheet" });
      });
      await settled(page, "#confirmDialog");
      if (how === "escape") await page.keyboard.press("Escape");
      else await page.mouse.click(195, 60);
      await expect(page.locator("#confirmDialog")).toHaveJSProperty("open", false);
      expect(await page.evaluate(() => window.__p), how).toBe(false);
    }
  });

  test("an alert ignores a backdrop tap", async ({ page }) => {
    await open(page);
    await page.evaluate(() => {
      window.__p = askConfirm({ title: "t", text: "x", accept: "OK" });
    });
    await settled(page, "#confirmDialog");
    await page.mouse.click(195, 60);
    await expect(page.locator("#confirmDialog")).toHaveJSProperty("open", true);
  });

  test("trennen asks 'Auf diesem iPhone trennen?' with a red 'Trennen' row", async ({ page }) => {
    await open(page);
    await page.evaluate(() => {
      window.__p = leaveOnlineCalendar();
    });
    await expect(page.locator("#confirmDialog")).toHaveClass(/action-sheet/);
    await expect(page.locator("#confirmDialogTitle")).toHaveText("Auf diesem iPhone trennen?");
    await expect(page.locator("#confirmAcceptBtn")).toHaveText("Trennen");
    await expect(page.locator("#confirmAcceptBtn")).toHaveClass(/danger/);
  });
});

test.describe("share", () => {
  async function stubShare(page) {
    await page.evaluate(() => {
      window.__shared = null;
      navigator.canShare = () => true;
      navigator.share = async (data) => {
        window.__shared = { files: (data.files || []).map((f) => f.name), url: data.url || null };
      };
    });
  }

  test("an offline parent chooses in an action sheet", { tag: "@ios" }, async ({ page }) => {
    await open(page);
    await stubShare(page);
    await page.click("#shareBtn");
    await expect(page.locator("#shareDialog")).toHaveJSProperty("open", true);
    await expect(page.locator("#shareDialog")).toHaveClass(/action-sheet/);
    await expect(page.locator("#shareDialogTitle")).toHaveText("August 2026 teilen");
    await expect(page.locator("#shareDialog button")).toHaveText([
      "Als Bild teilen",
      "Als Link zum Übernehmen senden",
      "Abbrechen",
    ]);
    await page.click('#shareDialog button[value="image"]');
    await page.waitForFunction(() => window.__shared);
    expect((await page.evaluate(() => window.__shared)).files[0]).toMatch(/\.png$/);
  });

  test("Abbrechen shares nothing", { tag: "@ios" }, async ({ page }) => {
    await open(page);
    await stubShare(page);
    await page.click("#shareBtn");
    // Sharing would start in the dialog's close handler: wait for it to run.
    await closeDialogAndSettle(page, "#shareDialog", () => page.click('#shareDialog button[value="cancel"]'));
    expect(await page.evaluate(() => window.__shared)).toBeNull();
  });

  for (const role of ["write", "read"]) {
    test(`with a shared calendar (${role === "read" ? "kid" : "parent"}) the image is shared straight away`, async ({ page }) => {
      await open(page);
      await stubShare(page);
      await page.evaluate((role) => {
        syncEngine.isEnabled = () => true;
        syncEngine.role = () => role;
        syncEngine.isReadOnly = () => syncEngine.isEnabled() && syncEngine.role() === "read";
      }, role);
      await page.click("#shareBtn");
      await page.waitForFunction(() => window.__shared);
      expect((await page.evaluate(() => window.__shared)).files[0]).toMatch(/\.png$/);
      expect(await page.evaluate(() => document.querySelector("dialog[open]"))).toBeNull();
    });
  }
});

test.describe("note sheet", () => {
  test("nav bar: Abbrechen left, the date centred, Sichern right and first submit", { tag: "@ios" }, async ({ page }) => {
    await open(page);
    await page.evaluate(() => openNoteDialog(new Date(2026, 11, 12)));
    await settled(page, "#noteDialog");
    await expect(page.locator("#noteDialogTitle")).toHaveText(/^Sa\.,? 12\. Dez\.$/); // WebKit's ICU drops the comma
    const cancel = await box(page, '#noteDialog button[value="cancel"]');
    const title = await box(page, "#noteDialogTitle");
    const save = await box(page, '#noteDialog button[value="save"]');
    expect(cancel.x + cancel.width).toBeLessThanOrEqual(title.x);
    expect(title.x + title.width).toBeLessThanOrEqual(save.x);
    expect(Math.abs(title.x + title.width / 2 - 195)).toBeLessThan(2);
    await expect(page.locator('#noteDialog button[value="cancel"]')).toHaveText("Abbrechen");
    await expect(page.locator('#noteDialog button[value="save"]')).toHaveText("Sichern");
    expect(await page.evaluate(() => document.querySelector('#noteDialog button[type="submit"]').value)).toBe("save");
    // Like the settings sheet: anchored at the bottom.
    const d = await box(page, "#noteDialog");
    expect(Math.abs(d.y + d.height - 844)).toBeLessThan(1);
  });

  // Migrated with the multi-line note field (tests/note-sheet-fill.spec.js):
  // the field is a textarea now, so plain Enter adds a line instead of
  // submitting the form; saving from the keyboard is Cmd/Ctrl+Enter.
  test("Enter in the field adds a line, Cmd/Ctrl+Enter saves", async ({ page }) => {
    await open(page);
    await page.evaluate(() => openNoteDialog(new Date(2026, 7, 20)));
    await expect(page.locator("#noteInput")).toBeFocused();
    await page.keyboard.type("Zoo");
    await page.keyboard.press("Enter");
    await expect(page.locator("#noteDialog")).toHaveJSProperty("open", true);
    await page.keyboard.type("Eis");
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect.poll(() => page.evaluate(() => state.notes["2026-08-20"])).toBe("Zoo\nEis");
  });

  test("the red delete row only shows with a note", { tag: "@ios" }, async ({ page }) => {
    await open(page, { notes: { "2026-08-05": "Zahnarzt" } });
    await page.evaluate(() => openNoteDialog(new Date(2026, 7, 6)));
    await expect(page.locator("#noteDeleteBtn")).toBeHidden();
    await expect(page.locator("#noteDeleteGroup")).toBeHidden();
    await page.keyboard.press("Escape");
    // The close handler runs on the (asynchronous) close event; reopen after it.
    await expect.poll(() => page.evaluate(() => stopNoteViewportTracking)).toBeNull();
    await page.evaluate(() => openNoteDialog(new Date(2026, 7, 5)));
    await expect(page.locator("#noteDeleteBtn")).toBeVisible();
    await expect(page.locator("#noteDeleteBtn")).toHaveText("Notiz löschen");
  });

  test("a kid reads the note as plain text with only 'Fertig'", { tag: "@ios" }, async ({ page }) => {
    await open(page, { notes: { "2026-08-05": "Zahnarzt um 15 Uhr, danach Eis essen und dann nach Hause" } });
    await page.evaluate(() => {
      syncEngine.isEnabled = () => true;
      syncEngine.role = () => "read";
      syncEngine.isReadOnly = () => syncEngine.isEnabled() && syncEngine.role() === "read";
      openNoteDialog(new Date(2026, 7, 5));
    });
    await settled(page, "#noteDialog");
    await expect(page.locator("#noteReadText")).toBeVisible();
    await expect(page.locator("#noteReadText")).toHaveText(/Zahnarzt um 15 Uhr/);
    await expect(page.locator("#noteInput")).toBeHidden();
    const visible = page.locator("#noteDialog button:visible");
    await expect(visible).toHaveCount(1);
    await expect(visible).toHaveText("Fertig");
    const fertig = await box(page, '#noteDialog button[value="cancel"]');
    const title = await box(page, "#noteDialogTitle");
    expect(fertig.x).toBeGreaterThanOrEqual(title.x + title.width);
    // Nothing focus-ringed or editable.
    expect(await page.evaluate(() => document.activeElement.id)).toBe("noteDialog");
    await page.click('#noteDialog button[value="cancel"]');
    await expect(page.locator("#noteDialog")).toHaveJSProperty("open", false);
  });
});

test.describe("320px with 20-character names", () => {
  test.use({ viewport: { width: 320, height: 640 } });

  const openers = {
    share: (page) => page.click("#shareBtn"),
    note: (page) => page.evaluate(() => openNoteDialog(new Date(2026, 7, 5))),
    noteDelete: async (page) => {
      await page.evaluate(() => openNoteDialog(new Date(2026, 7, 5)));
      await page.click("#noteDeleteBtn");
    },
    confirm: (page) =>
      page.evaluate(() => {
        askConfirm({ title: "Sicherung wiederherstellen?", text: "Deine Einträge werden ersetzt.", accept: "Ersetzen", danger: true });
      }),
    import: (page) =>
      page.evaluate(() => {
        location.hash = `#share=${base64UrlEncode(JSON.stringify({ y: 2026, m: 9, entries: { "2026-09-01": "p1" } }))}`;
      }),
    conflict: (page) =>
      page.evaluate(() => {
        resolveSyncConflicts([
          { key: "d:2026-08-14", mine: { o: "p1" }, theirs: { o: "both", n: "Kinderarzt 15 Uhr" } },
          { key: "settings", mine: {}, theirs: {} },
        ]);
      }),
    info: (page) =>
      page.evaluate(() => {
        askInfo({ title: "Link kopieren", text: "Halte den Link gedrückt.", detail: `${location.origin}/#share=${"x".repeat(300)}` });
      }),
  };

  for (const [name, openIt] of Object.entries(openers)) {
    test(`${name}: no horizontal overflow`, async ({ page }) => {
      await open(page, { notes: { "2026-08-05": "Zahnarzt" }, settings: LONG_NAMES });
      await openIt(page);
      await page.waitForSelector("dialog[open]");
      await page.waitForFunction(() =>
        [...document.querySelectorAll("dialog[open]")].every((d) => d.getAnimations({ subtree: true }).length === 0)
      );
      const r = await page.evaluate(() => {
        const dialogs = [...document.querySelectorAll("dialog[open]")];
        return {
          doc: document.documentElement.scrollWidth,
          inside: dialogs.every((d) => {
            const b = d.getBoundingClientRect();
            return b.left >= -0.5 && b.right <= 320.5 && d.scrollWidth <= d.clientWidth + 1;
          }),
          buttons: dialogs.every((d) =>
            [...d.querySelectorAll("button")].every((b) => b.offsetParent === null || b.scrollWidth <= b.clientWidth + 1)
          ),
        };
      });
      expect(r.doc).toBeLessThanOrEqual(320);
      expect(r.inside).toBe(true);
      expect(r.buttons).toBe(true);
    });
  }
});

for (const colorScheme of ["light", "dark"]) {
  test(`red text reads >= 4.5:1 on its card (${colorScheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    await open(page, { notes: { "2026-08-05": "Zahnarzt" } });
    await page.evaluate(() => openNoteDialog(new Date(2026, 7, 5)));
    const row = await page.evaluate(() => {
      const b = document.getElementById("noteDeleteBtn");
      return { fg: getComputedStyle(b).color, bg: getComputedStyle(b.closest(".group-card")).backgroundColor };
    });
    expect(contrast(row.fg, row.bg)).toBeGreaterThanOrEqual(4.5);
    await page.click("#noteDeleteBtn");
    const sheetRow = await page.evaluate(() => {
      const cs = getComputedStyle(document.getElementById("confirmAcceptBtn"));
      return { fg: cs.color, bg: cs.backgroundColor };
    });
    expect(contrast(sheetRow.fg, sheetRow.bg)).toBeGreaterThanOrEqual(4.5);
  });
}
