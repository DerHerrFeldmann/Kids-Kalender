// Redesign step 5/6: kid (read-only) layout, first-launch / empty states and
// the finishing touches that came with them.
const { test, expect } = require("@playwright/test");

test.use({ serviceWorkers: "block", viewport: { width: 390, height: 844 } });
test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-08-12T12:00:00"));
});

async function seed(page, { entries = {}, notes = {}, hintDismissed = true } = {}) {
  await page.goto("/index.html");
  await page.evaluate(
    ([e, n, h]) => {
      localStorage.clear();
      localStorage.setItem("kk.entries", JSON.stringify(e));
      localStorage.setItem("kk.notes", JSON.stringify(n));
      if (h) localStorage.setItem("kk.notesHintDismissed", "1");
    },
    [entries, notes, hintDismissed]
  );
  await page.reload();
  await page.waitForSelector("#dayGrid .day-cell");
}

function setReadOnly(page) {
  return page.evaluate(() => {
    syncEngine.isEnabled = () => true;
    syncEngine.role = () => "read";
    syncEngine.isReadOnly = () => syncEngine.isEnabled() && syncEngine.role() === "read";
    syncEngine.status = () => ({ state: "idle" });
    syncEngine.lastSyncAt = () => "2026-08-12T09:30:00Z";
    onSyncStateChange();
  });
}

const box = (page, sel) => page.locator(sel).boundingBox();

test.describe("kid device", () => {
  test("no reserved select-mode line: the card follows the title row directly", async ({ page }) => {
    await seed(page, { entries: { "2026-08-12": "p1", "2026-08-13": "p2" } });
    const parentGap = await page.evaluate(
      () => document.getElementById("calendarCard").getBoundingClientRect().top - document.getElementById("monthTitle").getBoundingClientRect().bottom
    );
    await setReadOnly(page);
    await expect(page.locator("#paintModeHint")).toBeHidden();
    const [title, card] = await Promise.all([box(page, "#monthTitle"), box(page, "#calendarCard")]);
    const kidGap = card.y - (title.y + title.height);
    expect(kidGap).toBeGreaterThanOrEqual(0);
    expect(kidGap).toBeLessThanOrEqual(12);
    expect(kidGap).toBeLessThan(parentGap);
  });

  test("toolbar holds only 'Heute' and the status; nav bar has no 'Auswählen'; no tip card", async ({ page }) => {
    await seed(page, { entries: { "2026-08-12": "p1" }, hintDismissed: false });
    await setReadOnly(page);
    const visible = await page.evaluate(() =>
      [...document.querySelectorAll(".brush-bar > *, .topbar button")]
        .filter((e) => e.getClientRects().length && getComputedStyle(e).visibility !== "hidden" && e.getBoundingClientRect().width > 0)
        .map((e) => e.id)
    );
    expect(visible.sort()).toEqual(["readOnlyNote", "settingsBtn", "shareBtn", "todayBtn"]);
    await expect(page.locator("#notesHint")).toBeHidden();
  });

  test("a kid's note opens in a sheet that fits its content", async ({ page }) => {
    await seed(page, { notes: { "2026-08-05": "Zahnarzt" } });
    await setReadOnly(page);
    await page.emulateMedia({ reducedMotion: "reduce" }); // no slide-up mid-measure
    await page.evaluate(() => openNoteDialog(new Date(2026, 7, 5)));
    const d = await box(page, "#noteDialog");
    expect(Math.abs(d.y + d.height - 844)).toBeLessThan(1); // still a bottom sheet
    expect(d.height).toBeLessThan(844 * 0.4);
    const text = await box(page, "#noteReadText");
    expect(text.y + text.height).toBeLessThanOrEqual(d.y + d.height);
    // A parent editing a note keeps the tall sheet (the keyboard comes up).
    await page.keyboard.press("Escape");
    await page.evaluate(() => {
      syncEngine.role = () => "write";
      syncEngine.isReadOnly = () => syncEngine.isEnabled() && syncEngine.role() === "read";
      openNoteDialog(new Date(2026, 7, 5));
    });
    const p = await box(page, "#noteDialog");
    expect(p.height).toBeGreaterThan(844 * 0.85);
  });
});

test.describe("first launch and empty months", () => {
  test("nothing assigned: no summary card, the tip card sits under the calendar", async ({ page }) => {
    await seed(page, { hintDismissed: false });
    await expect(page.locator("#summaryCard")).toBeHidden();
    await expect(page.locator("#notesHint")).toBeVisible();
    const [card, tip] = await Promise.all([box(page, "#calendarCard"), box(page, "#notesHint")]);
    const gap = tip.y - (card.y + card.height);
    expect(gap).toBeGreaterThan(0);
    expect(gap).toBeLessThanOrEqual(16);
    await expect(page.locator("#notesHint")).toContainText("Tippe auf einen Tag");
  });

  test("the first assigned day brings the summary card back", async ({ page }) => {
    await seed(page);
    await expect(page.locator("#summaryCard")).toBeHidden();
    await page.locator('.day-cell[data-date="2026-08-14"]').click();
    await expect(page.locator("#summaryCard")).toBeVisible();
    await expect(page.locator(".stats-row")).toBeVisible();
  });

  test("an empty later month keeps only the Wechsel line, no empty stats row", async ({ page }) => {
    await seed(page, { entries: { "2026-08-12": "p1", "2026-08-14": "p2" } });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.click("#nextMonth");
    await expect(page.locator("#monthTitle")).toHaveText("September 2026");
    await expect(page.locator("#summaryCard")).toBeVisible();
    await expect(page.locator("#handoverRow")).toBeVisible();
    await expect(page.locator(".stats-row")).toBeHidden();
  });

  test("'Kein Wechsel in Sicht' is plain secondary text, not a bold headline", async ({ page }) => {
    await seed(page, { entries: { "2026-08-01": "p1" } });
    const s = await page.locator("#handoverPlaceholder .stat-chip").evaluate((e) => ({
      weight: getComputedStyle(e).fontWeight,
      color: getComputedStyle(e).color,
    }));
    expect(s.weight).toBe("400");
    const muted = await page.evaluate(() => {
      const i = document.createElement("i");
      i.style.color = "var(--muted)";
      document.body.append(i);
      const c = getComputedStyle(i).color;
      i.remove();
      return c;
    });
    expect(s.color).toBe(muted);
  });
});

test.describe("finishing touches", () => {
  test("large title is bold 32px at 390px", async ({ page }) => {
    await seed(page);
    const t = await page.locator("#monthTitle").evaluate((e) => ({ size: parseFloat(getComputedStyle(e).fontSize), weight: getComputedStyle(e).fontWeight }));
    expect(t.weight).toBe("700");
    expect(t.size).toBeGreaterThanOrEqual(31.5);
    expect(t.size).toBeLessThanOrEqual(32.5);
  });

  test("settings group headers and footers are 13px footnotes in normal case", async ({ page }) => {
    await seed(page);
    await page.click("#settingsBtn");
    const r = await page.evaluate(() =>
      [document.querySelector(".group-header"), document.querySelector(".group-footer:not(:empty)")].map((e) => ({
        size: parseFloat(getComputedStyle(e).fontSize),
        transform: getComputedStyle(e).textTransform,
      }))
    );
    for (const h of r) expect(h).toEqual({ size: 13, transform: "none" });
  });

  test("main-screen cards share one radius token; the sheet uses the large one", async ({ page }) => {
    await seed(page, { entries: { "2026-08-12": "p1" }, hintDismissed: false });
    const radii = await page.evaluate(() =>
      ["#calendarCard", "#notesHint", "#summaryCard"].map((s) => getComputedStyle(document.querySelector(s)).borderTopLeftRadius)
    );
    expect(new Set(radii)).toEqual(new Set(["14px"]));
    await page.click("#settingsBtn");
    expect(await page.locator("#settingsDialog").evaluate((e) => getComputedStyle(e).borderTopLeftRadius)).toBe("18px");
  });

  test("no black filled button left: 'Fertig' is a plain tinted text button", async ({ page }) => {
    await seed(page);
    await page.click("#settingsBtn");
    const r = await page.locator("#settingsDoneBtn").evaluate((e) => ({ bg: getComputedStyle(e).backgroundColor, color: getComputedStyle(e).color }));
    expect(r.bg).toBe("rgba(0, 0, 0, 0)");
    expect(r.color).toBe("rgb(0, 102, 204)");
  });

  test("switch: white thumb, tinted when on", async ({ page }) => {
    await seed(page);
    await page.click("#settingsBtn");
    const sw = page.locator("#a11yAidsInput");
    expect(await sw.evaluate((e) => getComputedStyle(e).backgroundImage)).toMatch(/rgb\(255, 255, 255\)/);
    await page.locator("label", { has: sw }).click();
    expect(await sw.evaluate((e) => getComputedStyle(e).backgroundColor)).toBe("rgb(0, 102, 204)");
    await page.locator("label", { has: sw }).click();
  });
});
