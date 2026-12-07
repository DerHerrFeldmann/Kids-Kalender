const { test, expect } = require("@playwright/test");

test.use({ serviceWorkers: "block" });
test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-08-12T12:00:00"));
});

async function open(page) {
  await page.goto("/index.html");
  await page.waitForSelector("#dayGrid .day-cell");
}

// The select-mode toggle is now an iOS text button: armed, it reads "Fertig"
// in bold instead of showing an inverted background. Same intent as
// before: pressing the armed button must not make it look un-armed.
test("a pressed, armed select button still shows 'Fertig'", async ({ page }) => {
  await open(page);
  await page.click("#paintModeBtn");
  await expect(page.locator("#paintModeBtn")).toHaveClass(/active/);
  const box = await page.locator("#paintModeBtn").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  const pressed = await page.evaluate(() => {
    const el = document.getElementById("paintModeBtn");
    return { text: el.textContent, weight: getComputedStyle(el).fontWeight };
  });
  await page.mouse.up();
  expect(pressed).toEqual({ text: "Fertig", weight: "600" });
});

test("the notes hint is not flush against the calendar card", async ({ page }) => {
  await open(page);
  await page.evaluate(() => (document.getElementById("notesHint").hidden = false));
  const card = await page.locator("#calendarCard").boundingBox();
  const hint = await page.locator("#notesHint").boundingBox();
  expect(hint.y - (card.y + card.height)).toBeGreaterThanOrEqual(8);
});

// Migrated with the settings sheet: the leave row no longer floats between
// sections — it sits in the destructive group, the last one in the sheet,
// alone except for a parent's red "Gemeinsamen Kalender löschen…" above it.
test("the leave button sits in a group of its own, last in the sheet", async ({ page }) => {
  await open(page);
  await page.click("#settingsBtn");
  await page.evaluate(() => (document.getElementById("syncLeaveGroup").hidden = false));
  const r = await page.evaluate(() => {
    const btn = document.getElementById("syncLeaveBtn");
    const group = btn.closest(".group");
    return {
      rows: [...group.querySelectorAll(".row")].filter((row) => !row.hidden).map((row) => row.id),
      all: [...group.querySelectorAll(".row")].map((row) => row.id),
      last: group === [...document.querySelectorAll("#settingsDialog .group")].pop(),
    };
  });
  expect(r).toEqual({ rows: ["syncLeaveBtn"], all: ["syncDeleteBtn", "syncLeaveBtn"], last: true });
});

test("settings section headings rank below the dialog title", async ({ page }) => {
  await open(page);
  const sizes = await page.evaluate(() => {
    const px = (el) => parseFloat(getComputedStyle(el).fontSize);
    return {
      title: px(document.getElementById("settingsDialogTitle")),
      sections: [...document.querySelectorAll("#settingsDialog h3")].map((h) => px(h)),
    };
  });
  // Personen, Gemeinsamer Kalender, Erinnerung, Darstellung, Datensicherung
  // (the Kinder-Link and trennen groups have no header, as in iOS).
  expect(sizes.sections).toHaveLength(5);
  for (const size of sizes.sections) expect(size).toBeLessThan(sizes.title);
});

test("the browser bar and splash follow the colour scheme", async ({ page, request }) => {
  await open(page);
  const metas = await page.evaluate(() =>
    [...document.querySelectorAll('meta[name="theme-color"]')].map((m) => [m.media, m.content])
  );
  expect(metas).toContainEqual(["(prefers-color-scheme: dark)", "#0b0b0d"]);
  expect(metas).toContainEqual(["(prefers-color-scheme: light)", "#f4f4f6"]);
  const manifest = await (await request.get("/manifest.json")).json();
  expect(manifest.background_color).toBe("#f4f4f6");
  expect(manifest.theme_color).toBe("#f4f4f6");
});

test("the note dot of a split day stays clear of the diagonal", async ({ page }) => {
  await page.goto("/index.html");
  await page.evaluate(() => {
    localStorage.setItem("kk.entries", JSON.stringify({ "2026-08-05": "both" }));
    localStorage.setItem("kk.notes", JSON.stringify({ "2026-08-05": "Termin" }));
  });
  await page.reload();
  await page.waitForSelector("#dayGrid .day-cell");
  const { dot, cell } = await page.evaluate(() => {
    const c = document.querySelector('.day-cell[data-date="2026-08-05"]');
    return {
      cell: c.getBoundingClientRect().toJSON(),
      dot: c.querySelector(".note-dot").getBoundingClientRect().toJSON(),
    };
  });
  // Distance of the dot centre from the top-left to bottom-right diagonal.
  const px = dot.x + dot.width / 2 - cell.x;
  const py = dot.y + dot.height / 2 - cell.y;
  const distance = Math.abs(px * cell.height - py * cell.width) / Math.hypot(cell.width, cell.height);
  expect(distance).toBeGreaterThan(dot.width / 2 + 3);
});
