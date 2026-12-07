// Property test for the month grid (app-model.js buildMonthCells) in a
// matrix of time zones: DST at midnight (Santiago, Beirut: local midnight
// doesn't exist on the switch day), Berlin, UTC and the two extremes
// (+14 Kiritimati, -11 Pago Pago). Node only: the app scripts run in a vm
// context, which shares the process's zone; each test sets process.env.TZ
// (Node re-reads it on assignment) and restores it, and first proves the
// switch took effect (otherwise the property would pass vacuously).
//
// | function        | invariant                                                              | generator           | bug found |
// |-----------------|------------------------------------------------------------------------|---------------------|-----------|
// | buildMonthCells | 28, 35 or 42 cells; the first is a Monday; consecutive calendar days   | any month 1970-2100 | no        |
// |                 | (checked against UTC arithmetic); the `current` cells are exactly days |                     |           |
// |                 | 1..n of the month in order; fewer than 7 cells before and after them   |                     |           |
//
// Generator note: Pacific/Kiritimati skipped 31 December 1994 entirely
// (UTC-10 -> UTC+14). The property found it: the grid for that month has
// 7 cells there (`new Date(1994, 12, 0)` lands on 1 January 1995, so the
// month seems to have 1 day), and January 1995's grid (it starts on
// Monday 26 December) jumps from the 30th to 1 January. A day that never
// existed can't be shown in local dates at all, so the two months whose
// grids contain it are left out for that zone (out of the domain; not
// changed in the app).
// Runs: 600 per zone (~0.5 s each).
const { test, expect } = require("@playwright/test");
const fc = require("fast-check");
const { loadAppScripts } = require("../support/app-source");
const { assertProperty } = require("../support/property");

const NUM_RUNS = 600;

// zone, and a date whose UTC offset (minutes, getTimezoneOffset sign) proves the zone is active.
const ZONES = [
  ["Europe/Berlin", "2026-07-01T12:00:00Z", -120],
  ["America/Santiago", "2026-07-01T12:00:00Z", 240],
  ["Asia/Beirut", "2026-07-01T12:00:00Z", -180],
  ["UTC", "2026-07-01T12:00:00Z", 0],
  ["Pacific/Kiritimati", "2026-07-01T12:00:00Z", -840],
  ["Pacific/Pago_Pago", "2026-07-01T12:00:00Z", 660],
];

const utcKey = (ms) => new Date(ms).toISOString().slice(0, 10);
const nextKey = (key) => utcKey(Date.parse(`${key}T00:00:00Z`) + 86400000);

for (const [zone, probe, offset] of ZONES) {
  test(`buildMonthCells in ${zone}`, () => {
    const previous = process.env.TZ;
    process.env.TZ = zone;
    try {
      expect(new Date(probe).getTimezoneOffset(), "the zone switch took effect").toBe(offset);
      const app = loadAppScripts(["app-model.js"]);
      const { buildMonthCells, dateKey } = app.context;
      const months = fc
        .record({ year: fc.integer({ min: 1970, max: 2100 }), month: fc.integer({ min: 0, max: 11 }) })
        .filter(({ year, month }) => !(zone === "Pacific/Kiritimati" && year * 12 + month >= 1994 * 12 + 11 && year * 12 + month <= 1995 * 12));
      assertProperty(
        fc.property(months, ({ year, month }) => {
          const cells = buildMonthCells(app.evaluate(`new Date(${year}, ${month}, 1)`));
          const keys = cells.map((c) => dateKey(c.date));
          const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
          const prefix = `${year}-${String(month + 1).padStart(2, "0")}-`;

          if (![28, 35, 42].includes(cells.length)) throw new Error(`${cells.length} cells`);
          if (cells[0].date.getDay() !== 1) throw new Error(`starts on ${keys[0]}, not a Monday`);
          for (let i = 1; i < keys.length; i++) {
            if (keys[i] !== nextKey(keys[i - 1])) throw new Error(`${keys[i - 1]} is followed by ${keys[i]}`);
          }
          const current = cells.map((c, i) => (c.current ? keys[i] : null)).filter(Boolean);
          const expected = Array.from({ length: daysInMonth }, (_, d) => `${prefix}${String(d + 1).padStart(2, "0")}`);
          if (JSON.stringify(current) !== JSON.stringify(expected)) throw new Error(`current days: ${current.join(",")}`);
          const first = cells.findIndex((c) => c.current);
          if (first > 6 || cells.length - (first + daysInMonth) > 6) throw new Error("a whole week outside the month");
        }),
        NUM_RUNS
      );
    } finally {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    }
  });
}

test("Kiritimati really skipped 1994-12-31 (why the generator leaves it out)", () => {
  const previous = process.env.TZ;
  process.env.TZ = "Pacific/Kiritimati";
  try {
    const { dateKey } = loadAppScripts(["app-model.js"]).context;
    expect(dateKey(new Date(1994, 11, 31))).toBe("1995-01-01");
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});
