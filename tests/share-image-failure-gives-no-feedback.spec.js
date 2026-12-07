const { test, expect } = require("@playwright/test");
const { afterPageTimers, spyOnDownloads, startedDownloads, stubShare, shareCalls } = require("./support/page-probes");

test.use({ serviceWorkers: "block" });
test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-08-12T12:00:00"));
});

async function open(page) {
  await page.goto("/index.html");
  await page.waitForSelector("#dayGrid .day-cell");
}

test("a failing share sheet falls back to downloading the image", async ({ page }) => {
  await open(page);
  await page.evaluate(() => {
    navigator.canShare = () => true;
    navigator.share = async () => {
      throw new DOMException("expired", "NotAllowedError");
    };
  });
  const download = page.waitForEvent("download");
  await page.evaluate(() => shareCalendar());
  expect((await download).suggestedFilename()).toMatch(/^kalender-.*\.png$/);
});

test("cancelling the share sheet does not download anything", async ({ page }) => {
  await open(page);
  await stubShare(page, "AbortError");
  await spyOnDownloads(page);
  await page.evaluate(() => shareCalendar());
  // The image is encoded asynchronously (canvas.toBlob) before the share
  // sheet opens; once it was called, let its rejection be handled.
  await expect.poll(() => shareCalls(page)).toBe(1);
  await afterPageTimers(page, 0);
  expect(await startedDownloads(page)).toEqual([]);
});
