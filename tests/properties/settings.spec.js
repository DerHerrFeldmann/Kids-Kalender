// Property tests for the settings sanitising (app-storage.js
// sanitizeSettings via mergeLegacySettings, the path of both a stored
// settings blob on load and a backup's settings on restore). Node only.
// (Idempotence and valid hex for direct calls: tests/properties/sync-data.spec.js.)
//
// | function            | invariant                                                          | generator                      | bug found |
// |---------------------|--------------------------------------------------------------------|--------------------------------|-----------|
// | mergeLegacySettings | never throws on any JSON; colours are CSS hex (3/4/6/8 digits);    | fc.jsonValue, objects with     | no        |
// |                     | the owner colours are >= 60 apart (RGB distance); names are        | new and legacy (mine*/ex*)     |           |
// |                     | trimmed and non-empty; no legacy key is left; a second pass         | keys, near-identical colours,  |           |
// |                     | changes nothing; the synced settings (syncSnapshot) clamp names to  | names of any length            |           |
// |                     | 20 and are accepted by the server as they are                       |                                |           |
// Runs: 1000 (< 1 s).
// node:assert in the loop: Playwright's expect() costs ~10x more per call.
const assert = require("node:assert/strict");
const { test } = require("@playwright/test");
const fc = require("fast-check");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { ROOT, loadAppScripts } = require("../support/app-source");
const { assertProperty } = require("../support/property");

const NUM_RUNS = 1000;
const CSS_HEX = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const LEGACY_KEYS = ["mineName", "exName", "mineColor", "exColor"];

let server;
test.beforeAll(async () => {
  server = await import(pathToFileURL(path.join(ROOT, "server", "src", "validate.js")).href);
});

const hex = (min, max) => fc.string({ unit: fc.constantFrom(..."0123456789abcdefABCDEF"), minLength: min, maxLength: max });
const color = fc.oneof(
  hex(3, 3).map((h) => `#${h}`),
  hex(6, 6).map((h) => `#${h}`),
  hex(8, 8).map((h) => `#${h}`),
  fc.constantFrom("#808080", "#7f7f7f", "#000", "#fff", "red", "", null),
  fc.jsonValue({ maxDepth: 1 })
);
const name = fc.oneof(
  fc.string({ unit: "grapheme", maxLength: 40 }),
  fc.constantFrom("  ", "\t\n", "Papa", 0, 42, -1.5, null, true),
  fc.jsonValue({ maxDepth: 1 })
);
const settingsObject = fc.record(
  {
    p1Name: name,
    p2Name: name,
    p1Color: color,
    p2Color: color,
    mineName: name,
    exName: name,
    mineColor: color,
    exColor: color,
  },
  { requiredKeys: [] }
);
// A colour pair close together, the case the distance rule is for.
const nearPair = fc
  .tuple(fc.integer({ min: 0, max: 0xffffff }), fc.integer({ min: -20, max: 20 }), fc.integer({ min: -20, max: 20 }))
  .map(([rgb, d1, d2]) => {
    const clamp = (v) => Math.max(0, Math.min(255, v));
    const parts = [(rgb >> 16) & 255, (rgb >> 8) & 255, rgb & 255];
    const other = parts.map((v, i) => clamp(v + (i === 0 ? d1 : d2)));
    const toHex = (p) => `#${p.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
    return { p1Color: toHex(parts), p2Color: toHex(other) };
  });
const anySaved = fc.oneof(settingsObject, nearPair, fc.jsonValue({ maxDepth: 2 }));

test.describe("settings from storage or a backup", () => {
  test("always end up valid, distinguishable and stable", () => {
    const app = loadAppScripts(["app-model.js", "app-storage.js", "app-sync.js"]);
    const state = app.evaluate("state");
    const { mergeLegacySettings, sanitizeSettings, colorDistance, syncSnapshot } = app.context;
    const defaults = app.evaluate("({ ...DEFAULT_SETTINGS })");
    assertProperty(
      fc.property(anySaved, (saved) => {
        state.settings = { ...defaults };
        // As loadState and the restore call it: with something truthy.
        mergeLegacySettings(saved || {});
        const s = JSON.parse(JSON.stringify(state.settings));
        assert.match(s.p1Color, CSS_HEX);
        assert.match(s.p2Color, CSS_HEX);
        assert.ok(colorDistance(s.p1Color, s.p2Color) >= 60, `${s.p1Color} vs ${s.p2Color}`);
        for (const key of ["p1Name", "p2Name"]) {
          assert.equal(typeof s[key], "string");
          assert.equal(s[key], s[key].trim());
          assert.ok(s[key].length > 0);
        }
        for (const key of LEGACY_KEYS) assert.equal(Object.hasOwn(s, key), false, key);
        assert.deepEqual(JSON.parse(JSON.stringify(sanitizeSettings({ ...s }))), s);

        state.entries = {};
        state.notes = {};
        const synced = JSON.parse(JSON.stringify(syncSnapshot().settings));
        assert.ok(synced.p1Name.length <= 20);
        assert.ok(synced.p2Name.length <= 20);
        assert.deepEqual(server.normalizeItemValue("settings", synced), synced);
      }),
      NUM_RUNS
    );
  });
});
