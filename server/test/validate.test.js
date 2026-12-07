import { describe, expect, it } from "vitest";
import { generateKey, isWellFormedKey, sha256Hex } from "../src/util.js";
import {
  MAX_HANDOVERS,
  MAX_NOTE_LENGTH,
  isValidDateString,
  isValidItemKey,
  isValidSubscription,
  normalizeItemValue,
  sanitizeHandovers,
} from "../src/validate.js";

describe("keys", () => {
  it("generates 43-character base64url keys that are unique", () => {
    const keys = new Set(Array.from({ length: 50 }, generateKey));
    expect(keys.size).toBe(50);
    for (const key of keys) {
      expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(isWellFormedKey(key)).toBe(true);
    }
  });

  it.each([undefined, null, 42, "", "short", "a".repeat(44), `${"a".repeat(42)}!`, `${"a".repeat(42)} `])(
    "rejects malformed key %j",
    (key) => {
      expect(isWellFormedKey(key)).toBe(false);
    }
  );

  it("hashes to a stable 64-char hex digest", async () => {
    expect(await sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});

describe("isValidDateString", () => {
  it.each(["2026-01-01", "2024-02-29", "2026-12-31"])("accepts %s", (d) => {
    expect(isValidDateString(d)).toBe(true);
  });

  it.each(["2026-02-30", "2025-02-29", "2026-13-01", "2026-00-10", "2026-1-1", "26-01-01", "", null, 20260101])(
    "rejects %j",
    (d) => {
      expect(isValidDateString(d)).toBe(false);
    }
  );
});

describe("isValidItemKey", () => {
  it("accepts settings and real calendar days", () => {
    expect(isValidItemKey("settings")).toBe(true);
    expect(isValidItemKey("d:2026-05-17")).toBe(true);
  });

  it.each(["d:2026-02-30", "d:", "day:2026-05-17", "2026-05-17", "settings ", "__proto__", "d:2026-05-17\n", null, 7])(
    "rejects %j",
    (key) => {
      expect(isValidItemKey(key)).toBe(false);
    }
  );
});

describe("normalizeItemValue (days)", () => {
  const key = "d:2026-05-17";

  it("passes null through as a deletion for a valid key only", () => {
    expect(normalizeItemValue(key, null)).toBeNull();
    expect(normalizeItemValue("d:nope", null)).toBeUndefined();
  });

  it("keeps owner, split order and trimmed note in a fixed order", () => {
    const out = normalizeItemValue(key, { n: "  Arzt 15 Uhr ", s: "p2", o: "both" });
    expect(out).toEqual({ o: "both", s: "p2", n: "Arzt 15 Uhr" });
    expect(Object.keys(out)).toEqual(["o", "s", "n"]);
  });

  it("drops unknown fields", () => {
    expect(normalizeItemValue(key, { o: "p1", evil: "<script>" })).toEqual({ o: "p1" });
  });

  it("accepts a note-only day and drops a blank note", () => {
    expect(normalizeItemValue(key, { n: "Ausflug" })).toEqual({ n: "Ausflug" });
    expect(normalizeItemValue(key, { o: "p2", n: "   " })).toEqual({ o: "p2" });
  });

  it.each([
    [{}],
    [{ n: "   " }],
    [{ o: "none" }],
    [{ o: "mine" }],
    [{ o: "p1", s: "p2" }],
    [{ o: "both", s: "both" }],
    [{ s: "p1" }],
    [{ o: "p1", n: 5 }],
    [{ o: "p1", n: "x".repeat(MAX_NOTE_LENGTH + 1) }],
    ["p1"],
    [[]],
    [42],
  ])("rejects %j", (value) => {
    expect(normalizeItemValue(key, value)).toBeUndefined();
  });

  it("accepts a note of exactly the maximum length", () => {
    const n = "x".repeat(MAX_NOTE_LENGTH);
    expect(normalizeItemValue(key, { o: "p1", n })).toEqual({ o: "p1", n });
  });
});

describe("normalizeItemValue (settings)", () => {
  const valid = { p1Name: "Papa", p2Name: "Mama", p1Color: "#A3CF8F", p2Color: "#f7dd86" };

  it("normalizes names and lowercases colors", () => {
    expect(normalizeItemValue("settings", { ...valid, p1Name: "  Papa  " })).toEqual({
      ...valid,
      p1Name: "Papa",
      p1Color: "#a3cf8f",
    });
  });

  it.each([
    [{ p1Name: "" }],
    [{ p1Name: "   " }],
    [{ p2Name: "x".repeat(21) }],
    [{ p1Name: 5 }],
    [{ p1Color: "url(https://evil.example/x)" }],
    [{ p2Color: "red" }],
    [{ p1Color: 123 }],
    [{ p1Color: undefined }],
    // Only 3, 4, 6 or 8 hex digits are CSS colours; 5 and 7 are not.
    [{ p1Color: "#12345" }],
    [{ p2Color: "#1234567" }],
    [{ p1Color: "#123456789" }],
  ])("rejects %j", (patch) => {
    expect(normalizeItemValue("settings", { ...valid, ...patch })).toBeUndefined();
  });

  it.each(["#abc", "#abcd", "#aabbcc", "#aabbccdd"])("accepts the CSS hex colour %s", (color) => {
    expect(normalizeItemValue("settings", { ...valid, p2Color: color })?.p2Color).toBe(color);
  });

  it("rejects non-objects", () => {
    expect(normalizeItemValue("settings", "Papa")).toBeUndefined();
    expect(normalizeItemValue("settings", [])).toBeUndefined();
  });
});

describe("sanitizeHandovers", () => {
  it("returns an empty list for non-arrays", () => {
    expect(sanitizeHandovers(undefined)).toEqual([]);
    expect(sanitizeHandovers({})).toEqual([]);
  });

  it("drops malformed entries, trims, truncates and sorts by date", () => {
    const out = sanitizeHandovers([
      { date: "2026-06-10", toOwnerName: "  Mama ", note: "  Tasche  " },
      { date: "2026-06-01", toOwnerName: "Papa" },
      { date: "2026-02-30", toOwnerName: "Invalid date" },
      { date: "2026-06-05", toOwnerName: "   " },
      { date: "2026-06-06" },
      null,
      "x",
      { date: "2026-06-07", toOwnerName: "n".repeat(50), note: "" },
    ]);
    expect(out).toEqual([
      { date: "2026-06-01", toOwnerName: "Papa" },
      { date: "2026-06-07", toOwnerName: "n".repeat(20) },
      { date: "2026-06-10", toOwnerName: "Mama", note: "Tasche" },
    ]);
  });

  it("truncates without splitting an emoji or leaving a trailing space", () => {
    const [out] = sanitizeHandovers([
      { date: "2026-06-01", toOwnerName: `${"a".repeat(19)}😀`, note: `${"n".repeat(198)} 😀` },
    ]);
    expect(out.toOwnerName).toBe("a".repeat(19));
    expect(out.note).toBe("n".repeat(198));
  });

  it("caps the list length", () => {
    const many = Array.from({ length: MAX_HANDOVERS + 30 }, (_, i) => ({
      date: `2026-01-${String((i % 28) + 1).padStart(2, "0")}`,
      toOwnerName: "Papa",
    }));
    expect(sanitizeHandovers(many)).toHaveLength(MAX_HANDOVERS);
  });
});

describe("isValidSubscription", () => {
  const good = { endpoint: "https://push.example/abc", keys: { p256dh: "k", auth: "a" } };

  it("accepts a well-formed subscription", () => {
    expect(isValidSubscription(good)).toBe(true);
  });

  it.each([
    null,
    "x",
    {},
    { ...good, endpoint: "http://push.example/abc" },
    { ...good, endpoint: 5 },
    { ...good, keys: null },
    { ...good, keys: { p256dh: "k" } },
    { ...good, keys: { auth: "a" } },
  ])("rejects %j", (subscription) => {
    expect(isValidSubscription(subscription)).toBe(false);
  });
});
