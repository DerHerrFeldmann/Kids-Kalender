// Landscape. A desktop window wider than tall must keep its layout (an
// earlier landscape rule gated only on orientation broke <dialog> centring
// there); a touch phone in landscape is no longer forced back to portrait
// (WCAG 1.3.4) but shows the portrait layout as a centred column. The phone
// rule is gated on (hover: none) and (pointer: coarse).
const { test, expect } = require("@playwright/test");

test.use({ serviceWorkers: "block" });

async function htmlTransform(page) {
  return page.evaluate(() => getComputedStyle(document.documentElement).transform);
}

test("a landscape-shaped DESKTOP window (mouse/no touch) does not rotate <html>", async ({ browser }) => {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    hasTouch: false,
    serviceWorkers: "block",
  });
  try {
    const page = await context.newPage();
    await page.goto("/index.html");
    await page.waitForFunction(() => document.getElementById("dayGrid").children.length > 0);

    expect(await htmlTransform(page)).toBe("none");

    // The regression this guards against broke <dialog> centering specifically
    // (position:fixed containing-block changes once a transform is present on
    // an ancestor) -- assert the settings dialog still opens and is usable.
    await page.click("#settingsBtn");
    await expect(page.locator("#settingsDialog")).toBeVisible();
  } finally {
    await context.close();
  }
});

// Migrated deliberately: this used to assert that a landscape phone rotates
// <html> back to portrait (a CSS-faked orientation lock). That fails WCAG
// 1.3.4 Orientation (AA): on an iPhone mounted in landscape (wheelchair,
// stand) everything was sideways, and turned the other way upside down.
// Now landscape shows the portrait layout as a centred, vertically scrolling
// column with the toolbar pinned at the bottom.
test("a landscape-shaped TOUCH phone viewport is not rotated: a centred column, toolbar pinned, taps land", async ({ browser }) => {
  const context = await browser.newContext({
    viewport: { width: 926, height: 428 },
    hasTouch: true,
    isMobile: true,
    serviceWorkers: "block",
  });
  try {
    const page = await context.newPage();
    await page.goto("/index.html");
    await page.waitForFunction(() => document.getElementById("dayGrid").children.length > 0);

    expect(await htmlTransform(page)).toBe("none");

    const app = await page.evaluate(() => {
      const r = document.querySelector(".app").getBoundingClientRect();
      return { left: r.left, right: r.right, width: r.width };
    });
    expect(app.width).toBe(430);
    expect(Math.abs(app.left - (926 - app.right))).toBeLessThanOrEqual(1);

    // The toolbar stays on screen while the month scrolls under it.
    await page.evaluate(() => window.scrollTo(0, 0));
    const bar = await page.locator(".brush-group").boundingBox();
    expect(bar.y + bar.height).toBeLessThanOrEqual(428);

    // A real tap lands where the button is drawn.
    await page.evaluate(() => document.getElementById("prevMonth").click());
    await expect(page.locator("#todayBtn")).toBeEnabled();
    await page.locator("#todayBtn").tap();
    await expect(page.locator("#todayBtn")).toBeDisabled();
  } finally {
    await context.close();
  }
});
