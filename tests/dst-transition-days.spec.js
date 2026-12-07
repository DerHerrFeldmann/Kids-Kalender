// Daylight-saving transition days, in three time zones.
//
// Every date in the app is a local calendar day built with
// new Date(y, m, d) and compared via day keys; a day is 23 or 25 hours long
// on a transition day, and in some zones local midnight itself does not
// exist (Santiago and Beirut switch at 00:00, so the day starts at 01:00).
// These tests pin the clock on such days (and the evenings before them) and
// check what a person sees: the month grid, the today marker (also when the
// app is resumed across the transition night), the handover line ("morgen",
// "in 3 Tagen") and the nights per parent.
//
//   Europe/Berlin     2026-03-29 (02:00 -> 03:00), 2026-10-25 (03:00 -> 02:00),
//                     2027-03-28 (02:00 -> 03:00)
//   America/Santiago  2026-04-05 (00:00 -> Sat 23:00), 2026-09-06 (00:00 -> 01:00)
//                     - southern hemisphere, the year runs the other way
//   Asia/Beirut       2026-03-29 (00:00 -> 01:00), 2026-10-25 (00:00 -> Sat 23:00)
//
// Every zone also gets the Berlin dates (an ordinary day elsewhere is a
// useful control). Expected values are computed here with plain UTC date
// arithmetic, independent of any time zone.
const { test, expect } = require("@playwright/test");

test.use({ serviceWorkers: "block" });

const BERLIN_DATES = ["2026-03-29", "2026-10-25", "2027-03-28"];
const ZONES = {
  "Europe/Berlin": BERLIN_DATES,
  "America/Santiago": [...BERLIN_DATES, "2026-04-05", "2026-09-06"],
  "Asia/Beirut": BERLIN_DATES,
};

// --- Calendar arithmetic on day keys, in UTC (no DST anywhere) -------------

const keyToUtc = (key) => {
  const [y, m, d] = key.split("-").map(Number);
  return Date.UTC(y, m - 1, d);
};
const utcToKey = (t) => new Date(t).toISOString().slice(0, 10);
const addDays = (key, n) => utcToKey(keyToUtc(key) + n * 86400000);
const dayOf = (key) => Number(key.slice(8));

/** All grid keys for the month of `key`: Monday before the 1st to Sunday after the last. */
function expectedGrid(key) {
  const [y, m] = key.split("-").map(Number);
  const first = Date.UTC(y, m - 1, 1);
  const last = Date.UTC(y, m, 0);
  const leading = (new Date(first).getUTCDay() + 6) % 7;
  const trailing = 6 - ((new Date(last).getUTCDay() + 6) % 7);
  const cells = [];
  for (let t = first - leading * 86400000; t <= last + trailing * 86400000; t += 86400000) {
    cells.push({ date: utcToKey(t), outside: t < first || t > last });
  }
  return cells;
}

// --- Wall clock time in a zone -> instant -----------------------------------

function wallClock(zone, t) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(new Date(t));
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  return { key: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

/** The instant at which the clock in `zone` reads `key` `time` (which must exist there). */
function zoned(zone, key, time) {
  const [hh, mm] = time.split(":").map(Number);
  const wall = keyToUtc(key) + (hh * 60 + mm) * 60000;
  const offsetAt = (t) => {
    const w = wallClock(zone, t);
    const [wh, wm] = w.time.split(":").map(Number);
    return keyToUtc(w.key) + (wh * 60 + wm) * 60000 - t;
  };
  let t = wall - offsetAt(wall);
  t = wall - offsetAt(t);
  const check = wallClock(zone, t);
  if (check.key !== key || check.time !== time) throw new Error(`${key} ${time} does not exist in ${zone}`);
  return new Date(t);
}

// --- App helpers -------------------------------------------------------------

async function openAt(page, instant, entries = {}) {
  await page.clock.setFixedTime(instant);
  await page.goto("/index.html");
  await page.evaluate((e) => {
    localStorage.clear();
    localStorage.setItem("kk.entries", JSON.stringify(e));
  }, entries);
  await page.reload();
  await page.waitForSelector("#dayGrid .day-cell");
}

const gridCells = (page) =>
  page.locator("#dayGrid .day-cell").evaluateAll((cells) =>
    cells.map((c) => ({ date: c.dataset.date, outside: c.classList.contains("outside") }))
  );

const nights = (n) => String(n).replace(".", ",");

for (const [zone, dates] of Object.entries(ZONES)) {
  test.describe(zone, () => {
    test.use({ timezoneId: zone });

    for (const day of dates) {
      test(`${day}: month grid and today marker at night, noon and late evening`, async ({ page }) => {
        const grid = expectedGrid(day);
        for (const time of ["01:30", "12:00", "23:30"]) {
          await openAt(page, zoned(zone, day, time));
          expect(await gridCells(page), `${day} ${time}`).toEqual(grid);
          await expect(page.locator(".day-cell.today")).toHaveCount(1);
          await expect(page.locator(".day-cell.today")).toHaveAttribute("data-date", day);
          await expect(page.locator(".day-cell.today")).toHaveAttribute("aria-current", "date");
        }
      });

      test(`${day}: an app left open over the night before moves today on`, async ({ page }) => {
        const evening = zoned(zone, addDays(day, -1), "23:50");
        // 01:10 exists in every zone here, also where the day starts at 01:00.
        const morning = zoned(zone, day, "01:10");
        await page.clock.install({ time: evening });
        await page.goto("/index.html");
        await page.waitForSelector("#dayGrid .day-cell");
        await expect(page.locator(".day-cell.today")).toHaveAttribute("data-date", addDays(day, -1));
        await page.clock.setFixedTime(morning);
        await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
        await expect(page.locator(".day-cell.today")).toHaveAttribute("data-date", day);
        // And the same once more across the transition day itself.
        await page.clock.setFixedTime(zoned(zone, addDays(day, 1), "01:10"));
        await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
        await expect(page.locator(".day-cell.today")).toHaveAttribute("data-date", addDays(day, 1));
      });

      test(`${day}: handover line counts calendar days across the transition`, async ({ page }) => {
        // [today, time, days until Mama takes over]
        const cases = [
          [addDays(day, -1), "23:30", 1],
          [day, "01:30", 1],
          [addDays(day, -1), "12:00", 3],
          [day, "23:30", 3],
          [addDays(day, -2), "01:30", 3],
          [addDays(day, -1), "01:30", 2],
        ];
        for (const [today, time, days] of cases) {
          const switchDay = addDays(today, days);
          const entries = {};
          for (let k = addDays(today, -2); k < switchDay; k = addDays(k, 1)) entries[k] = "p1";
          for (let i = 0; i < 4; i++) entries[addDays(switchDay, i)] = "p2";
          await openAt(page, zoned(zone, today, time), entries);
          const expected = days === 1 ? "Wechsel zu Mama morgen" : `Wechsel zu Mama in ${days} Tagen`;
          await expect(page.locator("#handoverLabel"), `${today} ${time}`).toHaveText(expected);
          expect(await page.evaluate(() => dateKey(findNextHandover(new Date()).date))).toBe(switchDay);
        }
      });

      test(`${day}: nights per parent over the month with the transition`, async ({ page }) => {
        const [y, m] = day.split("-").map(Number);
        const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
        const entries = {};
        // Papa up to and including the transition day, a shared day after it
        // (if the month has one), Mama for the rest.
        for (let d = 1; d <= daysInMonth; d++) {
          const key = `${day.slice(0, 8)}${String(d).padStart(2, "0")}`;
          entries[key] = d <= dayOf(day) ? "p1" : d === dayOf(day) + 1 ? "both" : "p2";
        }
        const shared = dayOf(day) < daysInMonth ? 0.5 : 0;
        const p1 = dayOf(day) + shared;
        const p2 = daysInMonth - dayOf(day) - shared;
        for (const time of ["01:30", "23:30"]) {
          await openAt(page, zoned(zone, day, time), entries);
          await expect(page.locator("#p1StatLabel"), `${day} ${time}`).toHaveText(`Papa ${nights(p1)}`);
          await expect(page.locator("#p2StatLabel"), `${day} ${time}`).toHaveText(`Mama ${nights(p2)}`);
        }
      });
    }
  });
}
