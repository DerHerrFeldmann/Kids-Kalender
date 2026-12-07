// Property-based tests (fast-check) for the data the app hands to the shared
// calendar: whatever ends up in localStorage, a backup file or the settings,
// what the client sends must be accepted by the server's own validator
// (server/src/validate.js, imported as is), or one bad item jams the whole
// sync (the server refuses the entire chunk). Node only: the app functions run
// in a vm context (tests/support/app-source.js), no browser.
//
// Reproduce a failure with the seed and path fast-check prints, e.g.
//   FC_SEED=1234 npx playwright test tests/properties
const { test, expect } = require("@playwright/test");
const fc = require("fast-check");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { ROOT, loadAppScripts } = require("../support/app-source");

const NUM_RUNS = 500;

let server;
test.beforeAll(async () => {
  server = await import(pathToFileURL(path.join(ROOT, "server", "src", "validate.js")).href);
});

function loadApp() {
  return loadAppScripts(["app-model.js", "app-storage.js", "app-sync.js"]);
}

// The seed goes into the report, so a failure seen once can be replayed.
function assertProperty(property) {
  const seed = process.env.FC_SEED ? Number(process.env.FC_SEED) : Date.now() ^ (Math.random() * 2 ** 31);
  test.info().annotations.push({ type: "fast-check seed", description: String(seed) });
  fc.assert(property, { numRuns: NUM_RUNS, seed });
}

// Values made in the vm realm, compared as plain data.
const plain = (value) => JSON.parse(JSON.stringify(value));
const pad = (n, width) => String(n).padStart(width, "0");

// Real calendar days in the range the app works with.
const validDateKey = fc
  .record({ y: fc.integer({ min: 1970, max: 2100 }), m: fc.integer({ min: 1, max: 12 }), d: fc.integer({ min: 1, max: 31 }) })
  .map(({ y, m, d }) => {
    const date = new Date(Date.UTC(y, m - 1, Math.min(d, new Date(Date.UTC(y, m, 0)).getUTCDate())));
    return date.toISOString().slice(0, 10);
  });
// Anything shaped like YYYY-MM-DD: 2026-02-31, 2026-13-01, 0000-00-00, 9999-12-31 ...
const shapedDateKey = fc
  .tuple(fc.integer({ min: 0, max: 9999 }), fc.integer({ min: 0, max: 99 }), fc.integer({ min: 0, max: 99 }))
  .map(([y, m, d]) => `${pad(y, 4)}-${pad(m, 2)}-${pad(d, 2)}`);
const anyDateKey = fc.oneof(
  validDateKey,
  shapedDateKey,
  fc.constantFrom("2026-02-31", "2026-13-01", "2025-02-29", "1969-12-31", "2101-01-01", "__proto__", ""),
  fc.string({ maxLength: 12 })
);

const anyOwner = fc.oneof(fc.constantFrom("p1", "p2", "both", "mine", "ex", "p3", " p1", ""), fc.anything());
const validOwner = fc.constantFrom("p1", "p2", "both", "mine", "ex");

// Note text: emoji (surrogate pairs, ZWJ sequences), all kinds of whitespace,
// lone surrogates, up to 400 UTF-16 units.
const noteText = fc
  .array(
    fc.oneof(
      fc.constantFrom(" ", "\n", "\r\n", "\t", " ", " ", "😀", "👨‍👩‍👧", "🇩🇪", "\ud83d", "é"),
      fc.string({ unit: "grapheme", maxLength: 4 }),
      fc.string({ unit: "binary", maxLength: 2 })
    ),
    { maxLength: 200 }
  )
  .map((parts) => parts.join("").slice(0, 400));
const anyNote = fc.oneof({ weight: 4, arbitrary: noteText }, { weight: 1, arbitrary: fc.anything() });

const nameText = fc
  .array(fc.oneof(fc.constantFrom(" ", "\t", "😀", "　"), fc.string({ unit: "grapheme", maxLength: 3 })), {
    maxLength: 15,
  })
  .map((parts) => parts.join(""));
const hexDigits = (min, max) => fc.string({ unit: fc.constantFrom(..."0123456789abcdefABCDEF"), minLength: min, maxLength: max });
const anyColor = fc.oneof(
  hexDigits(1, 9).map((h) => `#${h}`),
  fc.constantFrom("#a3cf8f", "#fff", "red", "url(https://evil.example/x)", ""),
  fc.anything()
);
const anySettings = fc.record(
  { p1Name: fc.oneof(nameText, fc.anything()), p2Name: fc.oneof(nameText, fc.anything()), p1Color: anyColor, p2Color: anyColor },
  { requiredKeys: [] }
);

test.describe("syncSnapshot", () => {
  test("every item it produces is accepted by the server unchanged", () => {
    const app = loadApp();
    const state = app.evaluate("state");
    assertProperty(
      fc.property(
        fc.dictionary(anyDateKey, anyOwner, { maxKeys: 8 }),
        fc.dictionary(anyDateKey, anyNote, { maxKeys: 8 }),
        fc.dictionary(anyDateKey, anyOwner, { maxKeys: 8 }),
        anySettings,
        (entries, notes, splitOrder, settings) => {
          state.entries = entries;
          state.notes = notes;
          state.splitOrder = splitOrder;
          state.settings = settings;
          const items = plain(app.context.syncSnapshot());
          for (const [key, value] of Object.entries(items)) {
            // Accepted (not undefined), and the server's normalisation is a
            // no-op on it: nothing differs between what this device keeps as
            // synced and what every other device gets back.
            expect(server.normalizeItemValue(key, value), key).toEqual(value);
          }
          expect(items.settings).toBeDefined();
        }
      )
    );
  });

  test("keeps every real day with a valid owner or a note", () => {
    const app = loadApp();
    const state = app.evaluate("state");
    assertProperty(
      fc.property(fc.dictionary(validDateKey, fc.constantFrom("p1", "p2", "both"), { minKeys: 1, maxKeys: 8 }), (entries) => {
        state.entries = entries;
        state.notes = {};
        state.splitOrder = {};
        const items = plain(app.context.syncSnapshot());
        for (const [date, owner] of Object.entries(entries)) expect(items[`d:${date}`]).toEqual({ o: owner });
      })
    );
  });
});

test.describe("note and name normalisation", () => {
  test("is idempotent, within the limit, trimmed and never splits a surrogate pair", () => {
    const { context } = loadApp();
    const max = fc.constantFrom(20, 200);
    assertProperty(
      fc.property(noteText, max, (text, limit) => {
        const once = context.clampText(text, limit);
        // The server's copy (server/src/validate.js) is the same rule.
        expect(server.clampText(text, limit)).toBe(once);
        expect(context.clampText(once, limit)).toBe(once);
        expect(once.length).toBeLessThanOrEqual(limit);
        expect(once).toBe(once.trim());
        // A prefix of the trimmed input in whole code points (a cut emoji
        // would show up as a lone surrogate that differs from the pair).
        const codePoints = Array.from(once);
        expect(codePoints).toEqual(Array.from(text.trim()).slice(0, codePoints.length));
      })
    );
  });
});

test.describe("loading and restoring", () => {
  test("owner maps never keep a day the server would refuse, and keep every real one", () => {
    const { context } = loadApp();
    assertProperty(
      fc.property(
        fc.dictionary(anyDateKey, anyOwner, { maxKeys: 10 }),
        fc.dictionary(validDateKey, validOwner, { maxKeys: 5 }),
        (noise, valid) => {
          const out = plain(context.migrateLegacyOwnerMap({ ...noise, ...valid }));
          for (const key of Object.keys(out)) expect(server.isValidItemKey(`d:${key}`), key).toBe(true);
          for (const key of Object.keys(valid)) expect(out[key], key).toBeDefined();
        }
      )
    );
  });

  test("notes never keep a day the server would refuse or a note it would refuse", () => {
    const { context } = loadApp();
    assertProperty(
      fc.property(
        fc.dictionary(anyDateKey, anyNote, { maxKeys: 10 }),
        fc.dictionary(validDateKey, fc.string({ unit: "grapheme", minLength: 1, maxLength: 30 }).filter((s) => s.trim()), {
          maxKeys: 5,
        }),
        (noise, valid) => {
          const out = plain(context.sanitizeNotes({ ...noise, ...valid }));
          for (const [key, note] of Object.entries(out)) {
            expect(server.isValidItemKey(`d:${key}`), key).toBe(true);
            expect(server.normalizeItemValue(`d:${key}`, { n: note })).toEqual({ n: note });
          }
          for (const key of Object.keys(valid)) expect(out[key], key).toBeDefined();
          // Loading twice changes nothing.
          expect(plain(context.sanitizeNotes(out))).toEqual(out);
        }
      )
    );
  });
});

test.describe("sanitizeSettings", () => {
  test("is idempotent and always yields valid hex colours and names", () => {
    const { context } = loadApp();
    const CSS_HEX = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
    assertProperty(
      fc.property(anySettings, (raw) => {
        const once = plain(context.sanitizeSettings({ ...raw }));
        const twice = plain(context.sanitizeSettings({ ...once }));
        expect(twice).toEqual(once);
        expect(once.p1Color).toMatch(CSS_HEX);
        expect(once.p2Color).toMatch(CSS_HEX);
        for (const key of ["p1Name", "p2Name"]) {
          expect(typeof once[key]).toBe("string");
          expect(once[key]).toBe(once[key].trim());
          expect(once[key].length).toBeGreaterThan(0);
        }
      })
    );
  });
});
