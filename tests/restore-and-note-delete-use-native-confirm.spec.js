const { test, expect } = require("@playwright/test");

test.use({ serviceWorkers: "block" });
test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-08-12T12:00:00"));
});

test("deleting a note asks through the in-app dialog, not window.confirm", async ({ page }) => {
  let native = 0;
  page.on("dialog", (dialog) => {
    native++;
    dialog.dismiss();
  });
  await page.goto("/index.html");
  await page.evaluate(() => localStorage.setItem("kk.notes", JSON.stringify({ "2026-08-05": "Zahnarzt" })));
  await page.reload();
  await page.waitForSelector("#dayGrid .day-cell");
  await page.locator('.day-cell[data-date="2026-08-05"]').focus();
  await page.keyboard.press("Space");
  await page.click("#noteDeleteBtn");
  await expect(page.locator("#confirmDialog")).toHaveJSProperty("open", true);
  await page.click('#confirmDialog button[value="accept"]');
  await expect.poll(() => page.evaluate(() => localStorage.getItem("kk.notes"))).not.toContain("Zahnarzt");
  expect(native).toBe(0);
});

// Wording: "gemeinsamer Kalender", like the settings sheet.
test("restoring while online warns that the shared calendar is replaced for everyone", async ({ page }) => {
  await page.goto("/index.html");
  await page.waitForSelector("#dayGrid .day-cell");
  await page.evaluate(() => {
    syncEngine.isEnabled = () => true;
    document.getElementById("restoreInput").dispatchEvent(new Event("noop"));
  });
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const backupPath = path.join(os.tmpdir(), `kk-confirm-${Date.now()}.json`);
  fs.writeFileSync(backupPath, JSON.stringify({ entries: {} }));
  await page.locator("#restoreInput").setInputFiles(backupPath);
  await expect(page.locator("#confirmDialogText")).toContainText("gemeinsame Kalender");
});
