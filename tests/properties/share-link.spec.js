// Property tests for sharing a month as a link (app-share.js): the base64url
// coding and buildShareMonthPayload -> link -> parseShareHash ->
// mergeSharedMonth. Node only: the app scripts run in a vm context.
//
// | function                      | invariant                                                     | generator                     | bug found |
// |-------------------------------|---------------------------------------------------------------|-------------------------------|-----------|
// | base64UrlEncode/Decode        | decode(encode(s)) === s; only URL-safe characters, no padding  | well-formed unicode strings   | no        |
// | build -> link -> parse        | the parsed payload equals the built one                        | random calendar over 5 months | no        |
// | mergeSharedMonth              | afterwards the recipient's shared month equals the sender's,   | sender and recipient          | no        |
// |                               | every other day of the recipient is untouched                  | calendars, unicode notes      |           |
//
// Documented, not a bug: a lone surrogate (never produced by a text field)
// does not survive -- TextEncoder writes U+FFFD for it (example below).
// Runs: 500 each (~2 s).
const { test, expect } = require("@playwright/test");
const fc = require("fast-check");
const { loadAppScripts } = require("../support/app-source");
const { assertProperty } = require("../support/property");

const NUM_RUNS = 500;

function loadApp() {
  return loadAppScripts(["app-model.js", "app-storage.js", "app-editing.js", "app-share.js"], {
    TextEncoder,
    TextDecoder,
    atob,
    btoa,
    location: { hash: "", origin: "https://example.test", pathname: "/" },
    onLocalChange() {},
  });
}

const plain = (value) => JSON.parse(JSON.stringify(value));
const wellFormed = fc.string({ unit: "grapheme", maxLength: 60 });
const noteText = fc.oneof(
  fc.string({ unit: "grapheme", minLength: 1, maxLength: 40 }),
  fc.constantFrom("ä ö ü ß", "👨‍👩‍👧 Zoo", "🇩🇪", "日本語", "عربي", "a\nb", "{name}", "$&", "‍")
);

// Days from 2025-11-01 to 2026-03-31: the shared month is one of these five.
const MONTHS = [
  [2025, 11],
  [2025, 12],
  [2026, 1],
  [2026, 2],
  [2026, 3],
];
const day = fc
  .integer({ min: Date.UTC(2025, 10, 1) / 86400000, max: Date.UTC(2026, 2, 31) / 86400000 })
  .map((d) => new Date(d * 86400000).toISOString().slice(0, 10));
const calendar = fc.record({
  entries: fc.dictionary(day, fc.constantFrom("p1", "p2", "both"), { maxKeys: 40 }),
  notes: fc.dictionary(day, noteText, { maxKeys: 15 }),
  splitOrder: fc.dictionary(day, fc.constantFrom("p1", "p2"), { maxKeys: 15 }),
});
const monthKey = (y, m) => `${y}-${String(m).padStart(2, "0")}-`;

test.describe("share a month as a link", () => {
  test("base64url coding is lossless and URL-safe", () => {
    const { context } = loadApp();
    assertProperty(
      fc.property(wellFormed, (text) => {
        const encoded = context.base64UrlEncode(text);
        expect(encoded).toMatch(/^[A-Za-z0-9_-]*$/);
        expect(context.base64UrlDecode(encoded)).toBe(text);
      }),
      NUM_RUNS
    );
  });

  test("a lone surrogate comes back as U+FFFD (documented)", () => {
    const { context } = loadApp();
    expect(context.base64UrlDecode(context.base64UrlEncode("a\ud83d"))).toBe("a�");
  });

  test("link round trip replaces exactly the shared month", () => {
    const app = loadApp();
    const state = app.evaluate("state");
    const { buildShareMonthPayload, base64UrlEncode, parseShareHash, mergeSharedMonth } = app.context;
    assertProperty(
      fc.property(calendar, calendar, fc.constantFrom(...MONTHS), (sender, recipient, [y, m]) => {
        Object.assign(state, plain(sender));
        const payload = plain(buildShareMonthPayload(app.evaluate(`new Date(${y}, ${m - 1}, 1)`)));
        app.context.location.hash = `#share=${base64UrlEncode(JSON.stringify(payload))}`;
        const parsed = plain(parseShareHash());
        expect(parsed).toEqual(payload);

        Object.assign(state, plain(recipient));
        mergeSharedMonth(parsed);
        const prefix = monthKey(y, m);
        for (const map of ["entries", "notes", "splitOrder"]) {
          const inMonth = (obj) => Object.fromEntries(Object.entries(obj).filter(([k]) => k.startsWith(prefix)));
          const outside = (obj) => Object.fromEntries(Object.entries(obj).filter(([k]) => !k.startsWith(prefix)));
          expect(plain(inMonth(state[map])), `${map} of the month`).toEqual(inMonth(sender[map]));
          expect(plain(outside(state[map])), `${map} elsewhere`).toEqual(outside(recipient[map]));
        }
      }),
      NUM_RUNS
    );
  });
});
