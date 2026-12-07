// Property tests for sync.js stableStringify / sameValue: the engine's
// equality for sync values (is a local value the synced one? is a refused
// value still the refused one?). Node only.
//
// | function        | invariant                                                         | generator                     | bug found |
// |-----------------|-------------------------------------------------------------------|-------------------------------|-----------|
// | sameValue       | agrees with a reference deep equality of the values as JSON       | fc.jsonValue pairs: equal,    | yes (*)   |
// |                 | (node:util isDeepStrictEqual after a JSON round trip)              | reordered, mutated, unrelated |           |
// | stableStringify | key order never matters; output is valid JSON equal to the value  | fc.jsonValue, keys reversed   | yes (*)   |
// | sameValue       | an array never equals an object (`[1]` vs `{"0":1}`, `[]` vs `{}`)| non-empty/empty arrays        | yes (*)   |
//
// (*) stableStringify wrote arrays as objects ({"0":1}), so `[1]` and
// {"0":1} compared equal and the output of an array wasn't JSON of it; keys
// whose value is undefined made `{a: undefined}` differ from `{}` although
// both are `{}` on the wire. Fixed in sync.js; minimal examples below.
//
// Documented (JSON semantics, the wire format): -0 equals 0; NaN, undefined
// and null are all equal (JSON has only null); objects with toJSON (Date)
// are out of the domain -- sync values are plain JSON data.
//
// Runs: 1000 each (< 1 s).
const { test, expect } = require("@playwright/test");
const fc = require("fast-check");
const { isDeepStrictEqual } = require("node:util");
const { stableStringify, sameValue } = require("../../sync.js");
const { assertProperty } = require("../support/property");

const NUM_RUNS = 1000;

const asJson = (value) => JSON.parse(JSON.stringify(value ?? null));
const referenceEqual = (a, b) => isDeepStrictEqual(asJson(a), asJson(b));

// The same value with every object's keys in reverse order.
function reverseKeys(value) {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .reverse()
      .map((k) => [k, reverseKeys(value[k])])
  );
}

// Sync-shaped values too, so pairs are often close to each other.
const syncValue = fc.oneof(
  fc.jsonValue({ maxDepth: 3 }),
  fc.record({ o: fc.constantFrom("p1", "p2", "both"), s: fc.constantFrom("p1", "p2"), n: fc.string() }, { requiredKeys: [] })
);
const pair = syncValue.chain((a) =>
  fc.tuple(
    fc.constant(a),
    fc.oneof(
      fc.constant(structuredClone(a)),
      fc.constant(reverseKeys(a)),
      fc.constant(Array.isArray(a) ? Object.assign({}, a) : a && typeof a === "object" ? Object.values(a) : [a]),
      syncValue
    )
  )
);

test.describe("sameValue / stableStringify", () => {
  test("sameValue agrees with deep equality of the JSON values", () => {
    assertProperty(
      fc.property(pair, ([a, b]) => {
        expect(sameValue(a, b)).toBe(referenceEqual(a, b));
        expect(sameValue(b, a)).toBe(sameValue(a, b));
      }),
      NUM_RUNS
    );
  });

  test("key order never matters, and the output is JSON of the value", () => {
    assertProperty(
      fc.property(fc.jsonValue({ maxDepth: 4 }), (value) => {
        expect(stableStringify(reverseKeys(value))).toBe(stableStringify(value));
        expect(JSON.parse(stableStringify(value))).toEqual(asJson(value));
      }),
      NUM_RUNS
    );
  });

  test("an array never equals an object with the same entries", () => {
    assertProperty(
      fc.property(fc.array(fc.jsonValue({ maxDepth: 2 }), { maxLength: 5 }), (array) => {
        expect(sameValue(array, Object.assign({}, array))).toBe(false);
      }),
      NUM_RUNS
    );
  });

  // Minimal counterexamples the properties found.
  test("regressions: arrays vs objects, undefined members", () => {
    expect(sameValue([1], { 0: 1 })).toBe(false);
    expect(sameValue([], {})).toBe(false);
    expect(stableStringify([1, "a"])).toBe('[1,"a"]');
    expect(sameValue({ a: undefined }, {})).toBe(true);
    expect(sameValue([undefined], [null])).toBe(true);
  });

  test("documented JSON semantics: -0, NaN, undefined, null", () => {
    expect(sameValue(-0, 0)).toBe(true);
    expect(sameValue(NaN, null)).toBe(true);
    expect(sameValue(undefined, null)).toBe(true);
    expect(sameValue({ n: NaN }, { n: null })).toBe(true);
  });
});
