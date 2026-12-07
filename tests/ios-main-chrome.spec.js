// Step 2 of the iOS audit: the main screen's chrome follows the iOS pattern.
//  - Navigation bar: gear left; "Auswählen"/"Fertig" text button + share right.
//  - Large left-aligned month title outside the card, tinted ‹ › on its right,
//    the select-mode hint as a one-line subtitle that doesn't move the grid.
//  - Bottom toolbar: "Heute" | segmented person control | undo; sticky,
//    hairline, blurred, safe area once. Read-only: "Heute" + centred status.
//  - One --tint token for interactive text, >= 4.5:1 on the page background.
const { test, expect } = require("@playwright/test");

test.use({ serviceWorkers: "block", viewport: { width: 390, height: 844 } });
test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-08-12T12:00:00"));
});

async function seed(page, { entries = {}, settings = {}, hintDismissed = true } = {}) {
  await page.goto("/index.html");
  await page.evaluate(
    ([e, s, h]) => {
      localStorage.clear();
      localStorage.setItem("kk.entries", JSON.stringify(e));
      localStorage.setItem("kk.settings", JSON.stringify(s));
      if (h) localStorage.setItem("kk.notesHintDismissed", "1");
    },
    [entries, settings, hintDismissed]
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
const cssColor = (page, value) =>
  page.evaluate((v) => {
    const i = document.createElement("i");
    i.style.color = v;
    document.body.append(i);
    const c = getComputedStyle(i).color;
    i.remove();
    return c;
  }, value);

function luminance([r, g, b]) {
  const [R, G, B] = [r, g, b].map((v) => {
    v /= 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * R + 0.7152 * G + 0.0722 * B;
}
const rgb = (s) => s.match(/[\d.]+/g).slice(0, 3).map(Number);
const contrast = (a, b) => {
  const [l1, l2] = [luminance(rgb(a)), luminance(rgb(b))].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
};

test("navigation bar: gear left, then 'Auswählen' and share on the right; no grid icon", { tag: "@ios" }, async ({ page }) => {
  await seed(page);
  const ids = await page.evaluate(() => [...document.querySelectorAll(".topbar button")].map((b) => b.id));
  expect(ids).toEqual(["settingsBtn", "paintModeBtn", "shareBtn"]);
  await expect(page.locator("#paintModeBtn svg")).toHaveCount(0);
  await expect(page.locator("#paintModeBtn")).toHaveText("Auswählen");
  const [gear, select, share] = await Promise.all(["#settingsBtn", "#paintModeBtn", "#shareBtn"].map((s) => box(page, s)));
  expect(gear.x).toBeLessThan(select.x);
  expect(select.x + select.width).toBeLessThanOrEqual(share.x);
  expect(share.x + share.width).toBeGreaterThan(390 - 24);
});

// Migrated deliberately: this used to assert a constant aria-label "Mehrere
// Tage auswählen". That broke WCAG 2.5.3 (Label in Name): a voice-control
// user saying "Tippe auf Fertig" found no control named "Fertig". Now the
// visible word is the accessible name and the purpose is the (constant)
// description.
test("'Auswählen' toggles to 'Fertig' and back; the name is the visible word, the purpose its description", { tag: "@ios" }, async ({ page }) => {
  await seed(page);
  const btn = page.locator("#paintModeBtn");
  await expect(btn).not.toHaveAttribute("aria-label", /./);
  await expect(btn).toHaveAccessibleName("Auswählen");
  await expect(btn).toHaveAccessibleDescription("Mehrere Tage auswählen");
  await expect(btn).toHaveAttribute("aria-pressed", "false");
  await btn.click();
  await expect(btn).toHaveText("Fertig");
  await expect(btn).toHaveAttribute("aria-pressed", "true");
  await expect(btn).toHaveAccessibleName("Fertig");
  await expect(btn).toHaveAccessibleDescription("Mehrere Tage auswählen");
  await expect(page.getByRole("button", { name: "Fertig", exact: true })).toBeVisible();
  await btn.click();
  await expect(btn).toHaveText("Auswählen");
  await expect(btn).toHaveAttribute("aria-pressed", "false");
});

test("large left-aligned title outside the card with tinted chevrons on its right", { tag: "@ios" }, async ({ page }) => {
  await seed(page);
  expect(await page.evaluate(() => document.getElementById("calendarCard").contains(document.getElementById("monthTitle")))).toBe(false);
  const [title, prev, next, card] = await Promise.all(["#monthTitle", "#prevMonth", "#nextMonth", "#calendarCard"].map((s) => box(page, s)));
  expect(Math.abs(title.x - card.x)).toBeLessThanOrEqual(1);
  expect(title.y + title.height).toBeLessThanOrEqual(card.y);
  const titleText = await page.evaluate(() => {
    const r = document.createRange();
    r.selectNodeContents(document.getElementById("monthTitle"));
    return r.getBoundingClientRect().toJSON();
  });
  for (const b of [prev, next]) {
    expect(b.x).toBeGreaterThan(titleText.right);
    expect(b.y).toBeLessThan(titleText.bottom);
    expect(b.y + b.height).toBeGreaterThan(titleText.top);
    expect(b.height).toBeGreaterThanOrEqual(44);
  }
  expect(next.x + next.width).toBeGreaterThan(card.x + card.width - 8);
  const tint = await cssColor(page, "var(--tint)");
  for (const s of ["#prevMonth", "#nextMonth"]) {
    expect(await page.locator(s).evaluate((e) => getComputedStyle(e).color)).toBe(tint);
  }
});

test("peek cards built for a swipe carry no title of their own", async ({ page }) => {
  await seed(page);
  const r = await page.evaluate(() => {
    const card = buildCardContent(new Date(2026, 8, 1));
    return { headings: card.querySelectorAll("h1, .month-title").length, weekday: !!card.querySelector(".weekday-row") };
  });
  expect(r).toEqual({ headings: 0, weekday: true });
});

test("a swipe updates the title once the slide lands", { tag: "@ios" }, async ({ page }) => {
  await seed(page);
  await page.click("#nextMonth");
  await page.waitForFunction(() => !document.getElementById("calendarViewport").classList.contains("sliding"));
  await expect(page.locator("#monthTitle")).toHaveText("September 2026");
});

test("the select-mode hint is a subtitle under the title and the grid does not move", { tag: "@ios" }, async ({ page }) => {
  await seed(page);
  const before = await box(page, "#dayGrid");
  await page.click("#paintModeBtn");
  await expect(page.locator("#paintModeHint")).toBeVisible();
  const after = await box(page, "#dayGrid");
  expect(after.y).toBe(before.y);
  const [title, hint, card] = await Promise.all(["#monthTitle", "#paintModeHint", "#calendarCard"].map((s) => box(page, s)));
  expect(hint.y).toBeGreaterThanOrEqual(title.y + title.height - 1);
  expect(hint.y + hint.height).toBeLessThanOrEqual(card.y);
  expect(Math.abs(hint.x - title.x)).toBeLessThanOrEqual(1);
  const lines = await page.evaluate(() => {
    const r = document.createRange();
    r.selectNodeContents(document.getElementById("paintModeHint"));
    return r.getClientRects().length;
  });
  expect(lines).toBe(1);
  expect(await page.locator("#paintModeHint").evaluate((e) => getComputedStyle(e).backgroundColor)).toBe("rgba(0, 0, 0, 0)");
});

test("bottom toolbar: 'Heute' left, segmented control centre, undo right — one row", { tag: "@ios" }, async ({ page }) => {
  await seed(page);
  const [today, group, undo] = await Promise.all(["#todayBtn", ".brush-group", "#undoBtn"].map((s) => box(page, s)));
  const mid = (b) => b.y + b.height / 2;
  expect(Math.abs(mid(today) - mid(group))).toBeLessThan(2);
  expect(Math.abs(mid(undo) - mid(group))).toBeLessThan(2);
  expect(today.x + today.width).toBeLessThanOrEqual(group.x);
  expect(group.x + group.width).toBeLessThanOrEqual(undo.x);
  expect(Math.abs(group.x + group.width / 2 - 195)).toBeLessThan(2);
  for (const s of ["#todayBtn", "#undoBtn"]) {
    expect(await page.locator(s).evaluate((e) => e.closest("footer") !== null)).toBe(true);
  }
});

test("the toolbar sticks to the bottom with a hairline, blur and the safe area applied once", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 560 });
  await seed(page, { hintDismissed: false });
  const r = await page.evaluate(() => {
    const bar = document.querySelector(".brush-bar");
    const cs = getComputedStyle(bar);
    return {
      position: cs.position,
      bottom: bar.getBoundingClientRect().bottom,
      vh: window.innerHeight,
      border: parseFloat(cs.borderTopWidth),
      blur: cs.backdropFilter || cs.webkitBackdropFilter,
      scrollable: document.documentElement.scrollHeight > window.innerHeight,
    };
  });
  expect(r.scrollable).toBe(true);
  expect(r.position).toBe("sticky");
  expect(Math.abs(r.bottom - r.vh)).toBeLessThan(1);
  expect(r.border).toBeGreaterThan(0);
  expect(r.blur).toMatch(/blur/);
  const safeArea = await page.evaluate(() => {
    const hits = [];
    for (const sheet of document.styleSheets)
      for (const rule of sheet.cssRules)
        if (rule.style && /safe-area-inset-bottom/.test(rule.cssText)) hits.push(rule.selectorText);
    return hits;
  });
  // The action sheet also sits on the bottom edge and clears the home
  // indicator itself; each surface adds the inset exactly once.
  expect(safeArea.sort()).toEqual([".action-sheet", ".brush-bar"]);
});

test("'Heute' is a plain tinted text button, disabled on the current month", { tag: "@ios" }, async ({ page }) => {
  await seed(page);
  const today = page.locator("#todayBtn");
  await expect(today).toBeDisabled();
  const s = await today.evaluate((e) => {
    const cs = getComputedStyle(e);
    return { bg: cs.backgroundColor, color: cs.color, h: e.getBoundingClientRect().height };
  });
  expect(s.bg).toBe("rgba(0, 0, 0, 0)");
  expect(s.h).toBeGreaterThanOrEqual(44);
  // Migrated in step 5: disabled bar items turn gray (like iOS), not a faded
  // tint; still visible, at half opacity. Enabled it is the tint.
  const dis = await today.evaluate((e) => ({ color: getComputedStyle(e).color, opacity: parseFloat(getComputedStyle(e).opacity) }));
  expect(dis.color).toBe(await cssColor(page, "var(--muted)"));
  expect(dis.opacity).toBeGreaterThanOrEqual(0.4);
  expect(dis.opacity).toBeLessThan(1);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.click("#nextMonth");
  await expect(today).toBeEnabled();
  expect(await today.evaluate((e) => getComputedStyle(e).color)).toBe(await cssColor(page, "var(--tint)"));
});

test("segmented control: radiogroup of two 44px radios with a moving thumb", { tag: "@ios" }, async ({ page }) => {
  await seed(page);
  const group = page.locator('.brush-group[role="radiogroup"]');
  await expect(group).toHaveCount(1);
  await expect(group.locator('[role="radio"]')).toHaveCount(2);
  const [p1, p2, g] = await Promise.all(["#p1Brush", "#p2Brush", ".brush-group"].map((s) => box(page, s)));
  expect(p1.height).toBeGreaterThanOrEqual(44);
  expect(p2.height).toBeGreaterThanOrEqual(44);
  expect(Math.abs(p1.width - p2.width)).toBeLessThan(1);
  expect(p1.x).toBeLessThan(p2.x);
  const thumb = () =>
    page.evaluate(() => {
      const cs = getComputedStyle(document.querySelector(".brush-group"), "::before");
      return { content: cs.content, transform: cs.transform, bg: cs.backgroundColor };
    });
  const t1 = await thumb();
  expect(t1.content).not.toBe("none");
  await page.locator("#p1Brush").focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.locator("#p2Brush")).toHaveAttribute("aria-checked", "true");
  await expect(page.locator("#p2Brush")).toBeFocused();
  const t2 = await thumb();
  expect(t2.transform).not.toBe(t1.transform);
  const trackBg = await page.locator(".brush-group").evaluate((e) => getComputedStyle(e).backgroundColor);
  expect(t1.bg).not.toBe(trackBg);
  expect(g.height).toBeLessThan(60);
});

test("at 320px with two 20-character names nothing scrolls sideways and the names truncate", { tag: "@ios" }, async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await seed(page, { entries: { "2026-08-12": "p1", "2026-08-13": "p2" }, settings: { p1Name: "A".repeat(20), p2Name: "B".repeat(20) }, hintDismissed: false });
  const r = await page.evaluate(() => {
    const label = document.getElementById("p1Label");
    const cs = getComputedStyle(label);
    const bar = document.querySelector(".topbar").getBoundingClientRect();
    return {
      sw: document.documentElement.scrollWidth,
      cw: document.documentElement.clientWidth,
      groupRight: document.querySelector(".brush-group").getBoundingClientRect().right,
      undoRight: document.getElementById("undoBtn").getBoundingClientRect().right,
      overflow: cs.textOverflow,
      truncated: label.scrollWidth > label.clientWidth,
      labelLines: label.getClientRects().length,
      topbarRight: bar.right,
    };
  });
  expect(r.sw).toBeLessThanOrEqual(r.cw);
  expect(r.groupRight).toBeLessThanOrEqual(320);
  expect(r.undoRight).toBeLessThanOrEqual(320);
  expect(r.topbarRight).toBeLessThanOrEqual(320);
  expect(r.overflow).toBe("ellipsis");
  expect(r.truncated).toBe(true);
  expect(r.labelLines).toBe(1);
});

test("at 320px 'September 2026' fits beside the chevrons and the subtitle stays one line", { tag: "@ios" }, async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await seed(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.click("#nextMonth");
  await expect(page.locator("#monthTitle")).toHaveText("September 2026");
  await page.click("#paintModeBtn");
  const r = await page.evaluate(() => {
    const range = document.createRange();
    range.selectNodeContents(document.getElementById("monthTitle"));
    const sub = document.createRange();
    sub.selectNodeContents(document.getElementById("paintModeHint"));
    return {
      titleRight: range.getBoundingClientRect().right,
      prevLeft: document.getElementById("prevMonth").getBoundingClientRect().left,
      subtitleLines: sub.getClientRects().length,
    };
  });
  expect(r.titleRight).toBeLessThanOrEqual(r.prevLeft);
  expect(r.subtitleLines).toBe(1);
});

test("read-only toolbar shows 'Heute' and a centred status, no brush/undo/select", { tag: "@ios" }, async ({ page }) => {
  await seed(page);
  await setReadOnly(page);
  for (const s of [".brush-group", "#undoBtn", "#paintModeBtn"]) await expect(page.locator(s)).toBeHidden();
  await expect(page.locator("#todayBtn")).toBeVisible();
  const note = page.locator("#readOnlyNote");
  await expect(note).toHaveText(/^Nur ansehen · Stand \d\d:\d\d$/);
  const [today, n] = await Promise.all([box(page, "#todayBtn"), box(page, "#readOnlyNote")]);
  expect(Math.abs(today.y + today.height / 2 - (n.y + n.height / 2))).toBeLessThan(3);
  const textCenter = await note.evaluate((e) => {
    const r = document.createRange();
    r.selectNodeContents(e);
    const b = r.getBoundingClientRect();
    return b.left + b.width / 2;
  });
  expect(Math.abs(textCenter - 195)).toBeLessThan(3);
});

test("parents with a sync problem see the status line above the toolbar row", async ({ page }) => {
  await seed(page);
  await page.evaluate(() => {
    document.getElementById("readOnlyNote").textContent = "Offline – Änderungen werden gesendet, sobald du wieder online bist.";
  });
  const [n, g, t] = await Promise.all([box(page, "#readOnlyNote"), box(page, ".brush-group"), box(page, "#todayBtn")]);
  expect(n.y + n.height).toBeLessThanOrEqual(Math.min(g.y, t.y));
});

for (const scheme of ["light", "dark"]) {
  test(`one --tint token for interactive text, >= 4.5:1 on the page background (${scheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await seed(page, { hintDismissed: false });
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    await page.click("#nextMonth"); // enables "Heute"
    const tint = await cssColor(page, "var(--tint)");
    expect(tint).toBe(scheme === "light" ? "rgb(0, 102, 204)" : "rgb(10, 132, 255)");
    // The top bar glyphs are tinted like "Auswählen" next to them. The tip's
    // close button is a plain secondary xmark (--muted), as on iOS tips.
    for (const s of ["#todayBtn", "#paintModeBtn", "#prevMonth", "#nextMonth", "#settingsBtn", "#shareBtn"]) {
      expect(await page.locator(s).evaluate((e) => getComputedStyle(e).color), s).toBe(tint);
    }
    expect(await page.locator("#notesHintDismiss").evaluate((e) => getComputedStyle(e).color)).toBe(
      await cssColor(page, "var(--muted)")
    );
    const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    expect(contrast(tint, bg)).toBeGreaterThanOrEqual(4.5);
  });
}

test("the notes hint is a compact tip card with a 44px close button", { tag: "@ios" }, async ({ page }) => {
  await seed(page, { hintDismissed: false });
  const hint = page.locator("#notesHint");
  await expect(hint).toBeVisible();
  await expect(hint.locator(".tip-title")).toHaveText("Tage zuteilen");
  await expect(hint).toContainText("Tippe auf einen Tag, um ihn zuzuteilen. Halte gedrückt für eine Notiz.");
  const close = page.locator("#notesHintDismiss");
  await expect(close).toHaveAttribute("aria-label", "Hinweis schließen");
  const b = await close.boundingBox();
  expect(b.width).toBeGreaterThanOrEqual(44);
  expect(b.height).toBeGreaterThanOrEqual(44);
  const h = await hint.boundingBox();
  expect(b.x + b.width).toBeLessThanOrEqual(h.x + h.width + 1);
  await close.click();
  await expect(hint).toBeHidden();
  expect(await page.evaluate(() => localStorage.getItem("kk.notesHintDismissed"))).toBe("1");
});

test("next Wechsel and month stats sit in one inset card", { tag: "@ios" }, async ({ page }) => {
  await seed(page, { entries: { "2026-08-12": "p1", "2026-08-13": "p2" } });
  const same = await page.evaluate(() => {
    const a = document.getElementById("handoverRow").closest(".summary-card");
    const b = document.querySelector(".stats-row").closest(".summary-card");
    return a !== null && a === b;
  });
  expect(same).toBe(true);
  const bg = await page.locator(".summary-card").evaluate((e) => getComputedStyle(e).backgroundColor);
  expect(bg).toBe(await cssColor(page, "var(--card-bg)"));
});
