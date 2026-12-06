const { test, expect } = require("@playwright/test");

test.use({ serviceWorkers: "block" });
test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-08-12T12:00:00"));
});

async function open(page) {
  await page.goto("/index.html");
  await page.waitForSelector("#dayGrid .day-cell");
}

test("exported image uses a light day number on a dark owner fill", async ({ page }) => {
  await page.goto("/index.html");
  await page.evaluate(() => {
    localStorage.setItem("kk.entries", JSON.stringify({ "2026-08-05": "p1" }));
    localStorage.setItem("kk.settings", JSON.stringify({ p1Color: "#1a2b4c" }));
  });
  await page.reload();
  await page.waitForSelector("#dayGrid .day-cell");
  const inks = await page.evaluate(() => {
    const seen = [];
    const original = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, ...rest) {
      if (text === "5") seen.push(this.fillStyle);
      return original.call(this, text, ...rest);
    };
    drawCalendarToCanvas(document.getElementById("shareCanvas"));
    CanvasRenderingContext2D.prototype.fillText = original;
    return seen;
  });
  expect(inks).toContain("#ffffff");
});
