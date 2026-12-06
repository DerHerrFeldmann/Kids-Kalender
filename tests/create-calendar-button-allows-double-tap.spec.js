const { test, expect } = require("@playwright/test");

test.use({ serviceWorkers: "block" });
test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-08-12T12:00:00"));
});

async function open(page) {
  await page.goto("/index.html");
  await page.waitForSelector("#dayGrid .day-cell");
}

test("the create button is disabled while the calendar is being created", async ({ page }) => {
  await open(page);
  const states = await page.evaluate(async () => {
    let release;
    syncEngine.createCalendar = () => new Promise((resolve) => (release = resolve));
    const button = document.getElementById("syncCreateBtn");
    const running = createOnlineCalendar();
    const during = button.disabled;
    release();
    await running;
    return { during, after: button.disabled };
  });
  expect(states).toEqual({ during: true, after: false });
});
