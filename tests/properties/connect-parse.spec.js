// Property and example tests for KKSync.parseLinkInput (sync.js): what a
// person pastes into Einstellungen → "Mit Einladungslink verbinden" (the
// whole invite link, its fragment, `k=…&r=…` or a bare key, possibly wrapped
// in quotes or <…>, broken over lines or followed by a period). Node only.
//
// | function        | invariant                                                         | generator                          | bug found |
// |-----------------|-------------------------------------------------------------------|------------------------------------|-----------|
// | parseLinkInput  | round trip: buildLink(keys) in any allowed form and decoration    | key pairs (43 base64url chars),    | no        |
// |                 | parses back to exactly those keys                                 | page URLs, decorations             |           |
// | parseLinkInput  | soundness: a result's keys are well-formed and occur in the input | arbitrary strings, near-miss links | no        |
// | parseLinkInput  | a link whose key is not well-formed (length, alphabet) yields null| near-miss keys in every form       | no        |
//
// Seeds are recorded per run as a "fast-check seed" annotation (support/property.js).
// Runs: 1000 each (~1 s).
const { test, expect } = require("@playwright/test");
const fc = require("fast-check");
const { buildLink, parseLinkInput, parseLinkHash } = require("../../sync.js");
const { assertProperty } = require("../support/property");

const NUM_RUNS = 1000;
const KEY_RE = /^[A-Za-z0-9_-]{43}$/;
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".split("");

const keyOf = (length) => fc.array(fc.constantFrom(...ALPHABET), { minLength: length, maxLength: length }).map((a) => a.join(""));
const key = keyOf(43);
const pageUrl = fc.constantFrom(
  "https://derherrfeldmann.github.io/Kids-Kalender/",
  "https://derherrfeldmann.github.io/Kids-Kalender/index.html",
  "http://localhost:8934/",
  "https://example.org/some/path?x=1"
);

// The ways a link reaches the field: whole URL, its fragment, the fragment
// without '#', or (a single key) the bare key.
function forms(url, keys) {
  const hash = url.slice(url.indexOf("#"));
  const out = [url, hash, hash.slice(1)];
  if (!keys.readKey) out.push(keys.key);
  return out;
}

// Allowed decorations: surrounding whitespace/newlines, quotes, angle
// brackets, a trailing sentence mark, line breaks inside (mail wrapping),
// percent-encoding of the whole thing (a link passed through a URL encoder).
const space = fc.constantFrom("", " ", "  ", "\n", "\r\n", "\t", " \n ", " ", "​");
const wrap = fc.constantFrom(["", ""], ['"', '"'], ["'", "'"], ["<", ">"], ["“", "”"], ["„", "“"], ["«", "»"], ["‘", "’"], ["(", ")"], ["`", "`"]);
const trail = fc.constantFrom("", ".", ",", "!", "?", ";", ":", "…".slice(0, 0));
const decoration = fc.record({
  before: space,
  after: space,
  wrap,
  trail,
  breakAt: fc.option(fc.nat(), { nil: null }),
  breakWith: fc.constantFrom("\n", "\r\n", " \n", "\n "),
  encode: fc.boolean(),
});

function decorate(text, d) {
  let s = text;
  if (d.breakAt !== null) {
    const at = d.breakAt % (s.length + 1);
    s = s.slice(0, at) + d.breakWith + s.slice(at);
  }
  if (d.encode) s = encodeURIComponent(s);
  return `${d.before}${d.wrap[0]}${s}${d.wrap[1]}${d.trail}${d.after}`;
}

const compact = (s) => s.replace(/[\s​-‍⁠﻿]+/g, "");
function decodedVariants(s) {
  const out = [compact(s)];
  try {
    out.push(compact(decodeURIComponent(compact(s))));
  } catch {
    /* not percent-encoded */
  }
  return out;
}

test.describe("parseLinkInput", () => {
  test("examples: every accepted form", () => {
    const W = "W".repeat(43);
    const R = "r_-0".repeat(10) + "abc";
    const link = buildLink("https://derherrfeldmann.github.io/Kids-Kalender/", { key: W, readKey: R });
    const both = { key: W, readKey: R };
    expect(parseLinkInput(link)).toEqual(both);
    expect(parseLinkInput(`#k=${W}&r=${R}`)).toEqual(both);
    expect(parseLinkInput(`k=${W}&r=${R}`)).toEqual(both);
    expect(parseLinkInput(`  "${link}".\n`)).toEqual(both);
    expect(parseLinkInput(`<${link}>`)).toEqual(both);
    expect(parseLinkInput(`${link.slice(0, 50)}\n${link.slice(50)}`)).toEqual(both);
    expect(parseLinkInput(encodeURIComponent(link))).toEqual(both);
    expect(parseLinkInput(link.replace("#", "%23"))).toEqual(both);
    expect(parseLinkInput(W)).toEqual({ key: W, readKey: null });
    expect(parseLinkInput(` '${R}'. `)).toEqual({ key: R, readKey: null });
    // A kids link (k only).
    expect(parseLinkInput(buildLink("https://x.test/", { key: R }))).toEqual({ key: R, readKey: null });
    // Same result as the strict parser for the fragment it extracts.
    expect(parseLinkInput(link)).toEqual(parseLinkHash(new URL(link).hash));
  });

  test("examples: everything else is refused", () => {
    const W = "W".repeat(43);
    for (const input of [
      "",
      "   ",
      "\n",
      "hallo",
      "Hier ist der Link",
      W.slice(1),
      `${W}x`,
      `${W.slice(1)}!`,
      `${W.slice(0, 42)}=`,
      `${W.slice(0, 42)}+`,
      "https://example.org/",
      "https://example.org/#foo=bar",
      "https://derherrfeldmann.github.io/Kids-Kalender/#s=eyJ4IjoxfQ",
      `https://example.org/?k=${W}`,
      `#r=${W}&k=${W}`,
      `#k=${W}&r=short`,
      `#k=${W.slice(1)}`,
      `k=${W}${W}`,
      `${W} ${W}`,
      "%E0%A4%A",
      null,
      undefined,
      42,
      `#k=${W}`.repeat(200),
    ]) {
      expect(parseLinkInput(input), JSON.stringify(input)).toBeNull();
    }
  });

  test("property: any key pair, in any form and allowed decoration, parses back to the same keys", () => {
    assertProperty(
      fc.property(pageUrl, key, fc.option(key, { nil: null }), decoration, fc.nat(), (url, k, r, d, pick) => {
        const keys = { key: k, readKey: r };
        const link = buildLink(url, keys);
        const options = forms(link, keys);
        const input = decorate(options[pick % options.length], d);
        expect(parseLinkInput(input)).toEqual(keys);
      }),
      NUM_RUNS
    );
  });

  test("property: a result only ever holds well-formed keys that are in the input", () => {
    const nearMiss = fc
      .tuple(key, fc.option(key, { nil: null }), fc.string({ maxLength: 6 }), fc.nat(), fc.nat())
      .map(([k, r, junk, at, which]) => {
        const link = buildLink("https://x.test/", { key: k, readKey: r });
        const i = at % (link.length + 1);
        // Junk spliced in somewhere, or a character dropped.
        return which % 2 ? link.slice(0, i) + junk + link.slice(i) : link.slice(0, i) + link.slice(i + 1);
      });
    assertProperty(
      fc.property(fc.oneof(fc.string({ maxLength: 120 }), fc.string({ unit: "grapheme", maxLength: 80 }), nearMiss), (input) => {
        const result = parseLinkInput(input);
        if (result === null) return;
        expect(result.key).toMatch(KEY_RE);
        if (result.readKey !== null) expect(result.readKey).toMatch(KEY_RE);
        const haystacks = decodedVariants(input);
        expect(haystacks.some((h) => h.includes(result.key))).toBe(true);
        if (result.readKey) expect(haystacks.some((h) => h.includes(result.readKey))).toBe(true);
      }),
      NUM_RUNS
    );
  });

  test("property: a key of the wrong length or with a foreign character is refused in every form", () => {
    const badKey = fc.oneof(
      fc.integer({ min: 1, max: 80 }).filter((n) => n !== 43).chain(keyOf),
      fc.tuple(key, fc.nat(42), fc.constantFrom("+", "/", "=", "~", "*", "$", "ä", "§")).map(([k, i, c]) => k.slice(0, i) + c + k.slice(i + 1))
    );
    assertProperty(
      fc.property(pageUrl, badKey, fc.option(key, { nil: null }), fc.boolean(), decoration, fc.nat(), (url, bad, good, badIsRead, d, pick) => {
        // The bad key as k (with or without a good r), or as r next to a good k.
        const keys = badIsRead && good ? { key: good, readKey: bad } : { key: bad, readKey: good };
        const link = `${url}#k=${keys.key}${keys.readKey ? `&r=${keys.readKey}` : ""}`;
        const options = forms(link, keys);
        expect(parseLinkInput(decorate(options[pick % options.length], d))).toBeNull();
      }),
      NUM_RUNS
    );
  });
});
