const { test, expect } = require("@playwright/test");

test.use({ serviceWorkers: "block" });
test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-08-12T12:00:00"));
});

async function open(page) {
  await page.goto("/index.html");
  await page.waitForSelector("#dayGrid .day-cell");
}

test("leaving the online calendar switches reminders off first", async ({ page }) => {
  await open(page);
  const order = await page.evaluate(async () => {
    const calls = [];
    localStorage.setItem("kk.push.enabled.v2", "1");
    askConfirm = async () => true;
    disablePushNotifications = async () => {
      calls.push("disablePush");
    };
    syncEngine.leave = () => calls.push("leave");
    await leaveOnlineCalendar();
    return calls;
  });
  expect(order).toEqual(["disablePush", "leave"]);
});
