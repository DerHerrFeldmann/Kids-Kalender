// Property tests for the handover search (app-model.js findNextHandover and
// listUpcomingHandovers). Node only: the app scripts run in a vm context.
//
// | function               | invariant                                                       | generator              | bug found |
// |------------------------|-----------------------------------------------------------------|------------------------|-----------|
// | findNextHandover       | equals an independent reference (first day 1..60 whose owner is | start day 2020-2030,   | no        |
// |                        | p1/p2 and differs from the last filled day before it, or from   | owner runs (none, p1,  |           |
// |                        | the start day's owner if none), and listUpcomingHandovers()[0]   | p2, both) with gaps    |           |
// | listUpcomingHandovers  | equals the reference's full list                                 | and shared days        |           |
// | findNextHandover       | date strictly after the start, within 60 days, toOwner is the   | (same)                 | no        |
// |                        | owner of that day and differs from fromOwner                     |                        |           |
//
// Day keys of the generated map come from UTC arithmetic, not the app's own
// addDays/dateKey, so the app's local-date walking (DST days in the process
// zone, Europe/Berlin in CI) is checked too.
// Runs: 1000 (~3 s).
const { test, expect } = require("@playwright/test");
const fc = require("fast-check");
const { loadAppScripts } = require("../support/app-source");
const { assertProperty } = require("../support/property");

const NUM_RUNS = 1000;
const HORIZON = 60;

const utcKey = (start, offset) => new Date(start + offset * 86400000).toISOString().slice(0, 10);

// Owner of each day from the start (index 0) to past the horizon, as runs,
// so that stretches, gaps and shared days next to each other are common.
const ownerRuns = fc
  .array(fc.record({ owner: fc.constantFrom("none", "p1", "p2", "both"), length: fc.integer({ min: 1, max: 12 }) }), {
    maxLength: 14,
  })
  .map((runs) => {
    const owners = runs.flatMap(({ owner, length }) => Array(length).fill(owner));
    while (owners.length <= HORIZON + 2) owners.push("none");
    return owners;
  });
const startDay = fc.integer({ min: Date.UTC(2020, 0, 1) / 86400000, max: Date.UTC(2030, 11, 31) / 86400000 }).map((d) => d * 86400000);

// The reference, written differently on purpose: for each day, look back
// for the last filled day instead of carrying a running "previous owner".
function referenceHandovers(owners) {
  const found = [];
  for (let i = 1; i <= HORIZON; i++) {
    const owner = owners[i];
    if (owner !== "p1" && owner !== "p2") continue;
    const before = owners.slice(1, i).filter((o) => o !== "none");
    const last = before.length ? before[before.length - 1] : owners[0];
    if (owner !== last) found.push({ offset: i, fromOwner: last, toOwner: owner });
  }
  return found;
}

test.describe("findNextHandover", () => {
  test("matches the reference and listUpcomingHandovers", () => {
    const app = loadAppScripts(["app-model.js"]);
    const state = app.evaluate("state");
    const { findNextHandover, listUpcomingHandovers, parseDateKey, dateKey } = app.context;
    assertProperty(
      fc.property(startDay, ownerRuns, (start, owners) => {
        state.entries = {};
        owners.forEach((owner, i) => {
          if (owner !== "none") state.entries[utcKey(start, i)] = owner;
        });
        const from = parseDateKey(utcKey(start, 0));
        const expected = referenceHandovers(owners).map((h) => ({ ...h, date: utcKey(start, h.offset) }));
        const asKeys = (list) => list.map((h) => ({ date: dateKey(h.date), fromOwner: h.fromOwner, toOwner: h.toOwner }));
        const strip = (list) => list.map(({ offset, ...rest }) => rest);

        const next = findNextHandover(from);
        expect(next ? asKeys([next]) : []).toEqual(strip(expected.slice(0, 1)));
        expect(asKeys(listUpcomingHandovers(from))).toEqual(strip(expected));
        const first = listUpcomingHandovers(from)[0] ?? null;
        expect(next && dateKey(next.date)).toBe(first && dateKey(first.date));

        if (next) {
          const key = dateKey(next.date);
          expect(key > utcKey(start, 0)).toBe(true);
          expect(key <= utcKey(start, HORIZON)).toBe(true);
          expect(state.entries[key]).toBe(next.toOwner);
          expect(next.toOwner).not.toBe(next.fromOwner);
        }
      }),
      NUM_RUNS
    );
  });
});
