// Step 1 of the iOS audit: titles and wording.
//  - The month title reads like iOS ("August 2026"), not "AUGUST 26", and
//    reads naturally inside sentences (import dialog, share dialog).
//  - One vocabulary: "Wechsel" for a handover, "zuteilen" for a tap.
//  - The handover line says how far away it is ("morgen", "in 3 Tagen").
//  - The stats say which period they cover and disappear at 0/0.
//  - A successful backup export is not confirmed with an alert (iOS never
//    confirms a successful share); errors still are.
//  - The weekday header is a light "Mo Di Mi …" line, not a heavy band.
const { test, expect } = require("@playwright/test");
const { afterPageTimers, spyOnDownloads, startedDownloads, stubShare, shareCalls } = require("./support/page-probes");

test.use({ serviceWorkers: "block" });
test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-08-12T12:00:00"));
});

async function seed(page, entries = {}) {
  await page.goto("/index.html");
  await page.evaluate((e) => {
    localStorage.clear();
    localStorage.setItem("kk.entries", JSON.stringify(e));
  }, entries);
  await page.reload();
  await page.waitForSelector("#dayGrid .day-cell");
}

function luminance([r, g, b]) {
  const [R, G, B] = [r, g, b].map((v) => {
    v /= 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * R + 0.7152 * G + 0.0722 * B;
}
const rgb = (s) => s.match(/[\d.]+/g).slice(0, 3).map(Number);
function contrast(a, b) {
  const [l1, l2] = [luminance(rgb(a)), luminance(rgb(b))].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
}

test("the month title is 'August 2026' in normal case with a 4-digit year", { tag: "@ios" }, async ({ page }) => {
  await seed(page);
  await expect(page.locator("#monthTitle")).toHaveText("August 2026");
  expect(await page.evaluate(() => getComputedStyle(document.getElementById("monthTitle")).textTransform)).toBe("none");
  expect(await page.evaluate(() => monthTitle(new Date(2027, 0, 1)))).toBe("Januar 2027");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.click("#nextMonth");
  await expect(page.locator("#monthTitle")).toHaveText("September 2026");
});

// Alert redesign: the question is the alert title, the day count the message.
for (const [count, phrase] of [
  [1, "Der Link enthält 1 Tag."],
  [3, "Der Link enthält 3 Tage."],
]) {
  test(`the import dialog reads naturally for ${count} day(s)`, async ({ page }) => {
    await seed(page);
    const hash = await page.evaluate((n) => {
      const entries = {};
      for (let d = 1; d <= n; d++) entries[`2026-09-0${d}`] = "p1";
      return base64UrlEncode(JSON.stringify({ v: 1, y: 2026, m: 9, entries, notes: {}, splitOrder: {} }));
    }, count);
    await page.goto("about:blank");
    await page.goto(`/index.html#share=${hash}`);
    await page.waitForSelector("#importDialog[open]");
    await expect(page.locator("#importDialogTitle")).toHaveText("September 2026 übernehmen?");
    await expect(page.locator("#importDialogText")).toContainText(phrase);
    await expect(page.locator("#importDialogText")).not.toContainText("Tag(e)");
  });
}

// Action-sheet redesign: the month is in the sheet's title.
test("the share dialog names the month in normal case", async ({ page }) => {
  await seed(page);
  await page.click("#shareBtn");
  await expect(page.locator("#shareDialogTitle")).toHaveText("August 2026 teilen");
});

test("the next Wechsel says 'morgen' when it is tomorrow", { tag: "@ios" }, async ({ page }) => {
  await seed(page, { "2026-08-12": "p1", "2026-08-13": "p2" });
  await expect(page.locator("#handoverLabel")).toHaveText("Wechsel zu Mama morgen");
});

test("the next Wechsel says 'in 3 Tagen' when it is three days away", { tag: "@ios" }, async ({ page }) => {
  await seed(page, { "2026-08-12": "p1", "2026-08-13": "p1", "2026-08-14": "p1", "2026-08-15": "p2" });
  await expect(page.locator("#handoverLabel")).toHaveText("Wechsel zu Mama in 3 Tagen");
  await expect(page.locator("#handoverDate")).toHaveText(/^Sa\.,? 15\. Aug\.$/); // WebKit's ICU drops the comma
});

test("no upcoming Wechsel uses the same word", async ({ page }) => {
  await seed(page, { "2026-08-01": "p1" });
  await expect(page.locator("#handoverPlaceholder")).toHaveText("Kein Wechsel in Sicht");
});

test("the stats name their period", { tag: "@ios" }, async ({ page }) => {
  await seed(page, { "2026-08-01": "p1", "2026-08-02": "p2", "2026-08-03": "p2" });
  // Just "Nächte": the month is the title right above.
  await expect(page.locator("#statsPeriod")).toHaveText("Nächte");
  await expect(page.locator("#p1StatLabel")).toHaveText("Papa 1");
  await expect(page.locator("#p2StatLabel")).toHaveText("Mama 2");
});

test("the stats row is hidden when both have 0 nights in the displayed month", async ({ page }) => {
  await seed(page, { "2026-07-01": "p1" });
  await expect(page.locator(".stats-row")).toBeHidden();
  await page.evaluate(() => {
    setOwner(new Date(2026, 7, 5), "p1");
    refreshChrome();
  });
  await expect(page.locator(".stats-row")).toBeVisible();
});

test("the select-mode subtitle and radiogroup use 'zuteilen'", async ({ page }) => {
  await seed(page);
  await page.click("#paintModeBtn");
  await expect(page.locator("#paintModeHint")).toHaveText("Über Tage ziehen zum Zuteilen");
  await expect(page.locator(".brush-group")).toHaveAttribute("aria-label", "Person zum Zuteilen");
});

for (const mode of ["share", "download"]) {
  test(`a successful backup export (${mode}) shows no confirmation alert`, async ({ page }) => {
    await seed(page);
    const dialogs = [];
    page.on("dialog", (d) => {
      dialogs.push(d.message());
      d.dismiss();
    });
    await stubShare(page, "resolve");
    await page.evaluate((m) => (navigator.canShare = () => m === "share"), mode);
    await spyOnDownloads(page);
    await page.click("#settingsBtn");
    await page.click("#exportBtn");
    // Wait for the export to finish (shared or downloaded), then for any
    // follow-up it might queue.
    await expect.poll(async () => (await shareCalls(page)) + (await startedDownloads(page)).length).toBe(1);
    await afterPageTimers(page, 0);
    expect(dialogs).toEqual([]);
    await expect(page.locator("#infoDialog")).toHaveJSProperty("open", false);
  });
}

for (const scheme of ["light", "dark"]) {
  test(`the weekday header is a light line, not a band (${scheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await seed(page);
    const r = await page.evaluate(() => {
      const row = document.getElementById("weekdayRow");
      const span = row.querySelector("span");
      const card = document.getElementById("calendarCard");
      const root = getComputedStyle(document.documentElement);
      const probe = document.createElement("i");
      probe.style.fontSize = "var(--font-xs)";
      document.body.append(probe);
      const xs = getComputedStyle(probe).fontSize;
      probe.remove();
      return {
        labels: [...row.children].map((s) => s.textContent),
        rowBg: getComputedStyle(row).backgroundColor,
        transform: getComputedStyle(span).textTransform,
        color: getComputedStyle(span).color,
        size: getComputedStyle(span).fontSize,
        xs,
        cardBg: getComputedStyle(card).backgroundColor,
        ink: root.getPropertyValue("--ink"),
      };
    });
    expect(r.labels).toEqual(["Mo", "Di", "Mi", "Do", "Fr", "Sa", "So"]);
    expect(r.transform).toBe("none");
    expect(r.rowBg).toBe("rgba(0, 0, 0, 0)");
    expect(r.size).toBe(r.xs);
    expect(contrast(r.color, r.cardBg)).toBeGreaterThanOrEqual(4.5);
  });
}
