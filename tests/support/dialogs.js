const { expect } = require("@playwright/test");

// Waiting for a <dialog> to be closed *and handled*.
//
// dialog.close() flips `open` to false at once, but the "close" event - on
// which the app saves, re-renders the grid and cancels a pending long-press -
// is dispatched as a separate task. A test that acts right after `open`
// flips can therefore race the app's own close handler (e.g. a long-press
// that render() then cancels). This arms a listener before the action and
// resolves once the event has been dispatched; the app's listener was added
// at startup, so it has run by then.
async function closeDialogAndSettle(page, dialogSelector, action) {
  await page.evaluate((selector) => {
    const dialog = document.querySelector(selector);
    window.__kkDialogClosed = new Promise((resolve) => dialog.addEventListener("close", () => resolve(), { once: true }));
  }, dialogSelector);
  await action();
  await page.evaluate(() => window.__kkDialogClosed);
}

// Long-presses a day cell with the mouse and holds until the note dialog is
// open (the app's long-press timer is 500 ms; under load it can take longer,
// so this waits for the effect instead of sleeping a fixed time).
async function longPressOpensNote(page, cell) {
  await cell.scrollIntoViewIfNeeded();
  const box = await cell.boundingBox();
  if (!box) throw new Error("long-press target is not visible");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await expect(page.locator("#noteDialog"), "the long-press should open the note dialog").toHaveJSProperty("open", true);
  await page.mouse.up();
}

module.exports = { closeDialogAndSettle, longPressOpensNote };
