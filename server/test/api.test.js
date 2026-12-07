import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { MAX_CHANGES_PER_REQUEST } from "../src/limits.js";
import { generateKey } from "../src/util.js";
import { ORIGIN, api, day, newCalendar, read, write } from "./helpers.js";

describe("routing, CORS and errors", () => {
  it("answers the health check", async () => {
    const res = await api("GET", "/api/health");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, cron: null });
  });

  it("returns 404 json for unknown routes and wrong methods", async () => {
    expect((await api("GET", "/nope")).status).toBe(404);
    expect((await api("GET", "/api/calendars")).status).toBe(404);
    expect((await api("DELETE", "/api/changes")).body).toEqual({ error: "not_found" });
  });

  it("marks every JSON answer, errors and 404 included, no-store and nosniff", async () => {
    const { writeKey } = await newCalendar();
    const responses = [
      await api("GET", "/api/health"),
      await api("GET", "/api/changes?since=0", { key: writeKey }),
      await api("GET", "/api/changes?since=0", { key: "A".repeat(43) }), // 401
      await api("GET", "/api/changes?since=x", { key: writeKey }), // 400
      await api("POST", "/api/changes", { key: writeKey, body: "{" }), // 400 invalid_json
      await api("GET", "/nope"), // 404
    ];
    expect(responses.map((r) => r.status)).toEqual([200, 200, 401, 400, 400, 404]);
    for (const res of responses) {
      expect(res.headers.get("Content-Type")).toBe("application/json");
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    }
  });

  it("answers preflight requests without auth", async () => {
    const res = await api("OPTIONS", "/api/changes", { origin: ORIGIN });
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
    expect(res.headers.get("Access-Control-Allow-Headers")).toContain("Authorization");
  });

  it("allows the www origin too", async () => {
    const res = await api("GET", "/api/health", { origin: "https://www.apartogether.de" });
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://www.apartogether.de");
  });

  it.each(["https://evil.example", "https://apartogether.de.evil.example", "http://apartogether.de"])(
    "does not grant CORS to %s",
    async (origin) => {
      const res = await api("GET", "/api/health", { origin });
      expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    }
  );

  it("sends no CORS allow header without an Origin", async () => {
    const res = await api("GET", "/api/health");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("marks api responses as not cacheable", async () => {
    const res = await api("GET", "/api/health");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("adds CORS headers to error responses so the browser can read them", async () => {
    const res = await api("GET", "/api/changes", { origin: ORIGIN });
    expect(res.status).toBe(401);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
  });
});

describe("creating a calendar", () => {
  it("returns two different well-formed keys and revision 0", async () => {
    const res = await api("POST", "/api/calendars");
    expect(res.status).toBe(201);
    expect(res.body.rev).toBe(0);
    expect(res.body.writeKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(res.body.readKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(res.body.writeKey).not.toBe(res.body.readKey);
  });

  it("never stores the keys themselves", async () => {
    const { writeKey, readKey } = await newCalendar();
    const row = await env.DB.prepare("SELECT write_hash, read_hash FROM calendars").first();
    expect(JSON.stringify(row)).not.toContain(writeKey);
    expect(JSON.stringify(row)).not.toContain(readKey);
    expect(row.write_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("creates independent calendars", async () => {
    const a = await newCalendar();
    const b = await newCalendar();
    await write(a.writeKey, [day("2026-05-01", { o: "p1" })]);
    expect((await read(b.writeKey)).body.items).toEqual([]);
  });
});

describe("authentication", () => {
  it("rejects a missing, malformed or unknown key with 401", async () => {
    const { writeKey } = await newCalendar();
    expect((await api("GET", "/api/changes")).status).toBe(401);
    expect((await api("GET", "/api/changes", { headers: { Authorization: "Basic abc" } })).status).toBe(401);
    expect((await api("GET", "/api/changes", { key: "short" })).status).toBe(401);
    expect((await api("GET", "/api/changes", { key: "A".repeat(43) })).status).toBe(401);
    expect((await api("GET", "/api/changes", { key: `${writeKey.slice(0, 42)}${writeKey.endsWith("A") ? "B" : "A"}` })).status).toBe(
      401
    );
  });

  it("does not accept the key as a query parameter", async () => {
    const { writeKey } = await newCalendar();
    const res = await api("GET", `/api/changes?key=${writeKey}`);
    expect(res.status).toBe(401);
  });

  it("tells the role of the key", async () => {
    const { writeKey, readKey } = await newCalendar();
    expect((await read(writeKey)).body.role).toBe("write");
    expect((await read(readKey)).body.role).toBe("read");
  });

  it("refreshes the activity stamp of an idle calendar, but not on every read", async () => {
    const { writeKey } = await newCalendar();
    const old = new Date(Date.now() - 3 * 86400000).toISOString();
    await env.DB.prepare("UPDATE calendars SET last_active_at = ?1").bind(old).run();
    await read(writeKey);
    const refreshed = (await env.DB.prepare("SELECT last_active_at FROM calendars").first()).last_active_at;
    expect(refreshed > old).toBe(true);
    await read(writeKey);
    const again = (await env.DB.prepare("SELECT last_active_at FROM calendars").first()).last_active_at;
    expect(again).toBe(refreshed);
  });
});

describe("read-only keys", () => {
  it("can read what the write key wrote", async () => {
    const { writeKey, readKey } = await newCalendar();
    await write(writeKey, [day("2026-05-01", { o: "p1" })]);
    const res = await read(readKey);
    expect(res.status).toBe(200);
    expect(res.body.items.map((i) => i.key)).toEqual(["d:2026-05-01"]);
  });

  it("cannot write, rotate keys or set handovers (403)", async () => {
    const { readKey, writeKey } = await newCalendar();
    expect((await write(readKey, [day("2026-05-01", { o: "p1" })])).body).toEqual({ error: "read_only" });
    expect((await write(readKey, [day("2026-05-01", { o: "p1" })])).status).toBe(403);
    expect((await api("POST", "/api/keys/rotate", { key: readKey, body: { which: "read" } })).status).toBe(403);
    expect((await api("POST", "/api/handovers", { key: readKey, body: { handovers: [] } })).status).toBe(403);
    // ...and nothing changed.
    expect((await read(writeKey)).body.items).toEqual([]);
  });

  it("cannot force-overwrite either", async () => {
    const { readKey } = await newCalendar();
    expect((await write(readKey, [day("2026-05-01", { o: "p1" })], { force: true })).status).toBe(403);
  });
});

describe("reading changes", () => {
  it.each(["abc", "-1", "1.5", "", "9999999999999999"])("rejects since=%s", async (since) => {
    const { writeKey } = await newCalendar();
    const res = await api("GET", `/api/changes?since=${since}`, { key: writeKey });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_since");
  });

  it("defaults since to 0", async () => {
    const { writeKey } = await newCalendar();
    await write(writeKey, [day("2026-05-01", { o: "p1" })]);
    const res = await api("GET", "/api/changes", { key: writeKey });
    expect(res.body.items).toHaveLength(1);
  });

  it("returns only items changed after `since`, in revision order", async () => {
    const { writeKey } = await newCalendar();
    const first = await write(writeKey, [day("2026-05-02", { o: "p1" }), day("2026-05-01", { o: "p2" })]);
    await write(writeKey, [day("2026-05-03", { o: "both", s: "p1" })]);
    const all = await read(writeKey);
    expect(all.body.items.map((i) => i.key)).toEqual(["d:2026-05-01", "d:2026-05-02", "d:2026-05-03"]);
    const delta = await read(writeKey, first.body.rev);
    expect(delta.body.items.map((i) => i.key)).toEqual(["d:2026-05-03"]);
    expect(delta.body.rev).toBe(2);
    expect((await read(writeKey, 2)).body.items).toEqual([]);
  });

  it("returns parsed values and per-item revisions", async () => {
    const { writeKey } = await newCalendar();
    await write(writeKey, [day("2026-05-01", { o: "both", s: "p2", n: "Zoo" })]);
    const { items } = (await read(writeKey)).body;
    expect(items).toEqual([{ key: "d:2026-05-01", value: { o: "both", s: "p2", n: "Zoo" }, rev: 1, deleted: false }]);
  });
});

describe("writing changes: validation", () => {
  it("rejects malformed bodies", async () => {
    const { writeKey } = await newCalendar();
    expect((await api("POST", "/api/changes", { key: writeKey, body: "not json" })).body.error).toBe("invalid_json");
    expect((await api("POST", "/api/changes", { key: writeKey, body: "[]" })).body.error).toBe("invalid_json");
    expect((await api("POST", "/api/changes", { key: writeKey, body: "null" })).body.error).toBe("invalid_json");
    expect((await api("POST", "/api/changes", { key: writeKey, body: {} })).body.error).toBe("invalid_changes");
    expect((await api("POST", "/api/changes", { key: writeKey, body: { changes: [] } })).body.error).toBe(
      "invalid_changes"
    );
  });

  it("rejects oversized bodies", async () => {
    const { writeKey } = await newCalendar();
    const res = await api("POST", "/api/changes", { key: writeKey, body: JSON.stringify({ pad: "x".repeat(300000) }) });
    expect(res.status).toBe(413);
    expect(res.body.error).toBe("body_too_large");
  });

  it("rejects more than the allowed number of changes", async () => {
    const { writeKey } = await newCalendar();
    const changes = Array.from({ length: MAX_CHANGES_PER_REQUEST + 1 }, (_, i) =>
      day(`2026-01-${String((i % 28) + 1).padStart(2, "0")}`, { o: "p1" })
    );
    const res = await write(writeKey, changes);
    expect(res.status).toBe(413);
    expect(res.body.error).toBe("too_many_changes");
  });

  it("accepts exactly the allowed number of changes", async () => {
    const { writeKey } = await newCalendar();
    const changes = [];
    for (let i = 0; i < MAX_CHANGES_PER_REQUEST; i++) {
      const date = new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
      changes.push(day(date, { o: "p1" }));
    }
    const res = await write(writeKey, changes);
    expect(res.status).toBe(200);
    expect(res.body.applied).toHaveLength(MAX_CHANGES_PER_REQUEST);
  });

  it.each([
    ["bad key", { key: "x:1", value: { o: "p1" }, baseRev: 0 }],
    ["impossible date", { key: "d:2026-02-30", value: { o: "p1" }, baseRev: 0 }],
    ["bad owner", { key: "d:2026-05-01", value: { o: "x" }, baseRev: 0 }],
    ["negative baseRev", { key: "d:2026-05-01", value: { o: "p1" }, baseRev: -1 }],
    ["fractional baseRev", { key: "d:2026-05-01", value: { o: "p1" }, baseRev: 1.5 }],
    ["string baseRev", { key: "d:2026-05-01", value: { o: "p1" }, baseRev: "0" }],
    ["missing key", { value: { o: "p1" }, baseRev: 0 }],
    ["null change", null],
  ])("rejects a change with %s and applies none of the batch", async (_name, bad) => {
    const { writeKey } = await newCalendar();
    const res = await write(writeKey, [day("2026-05-02", { o: "p1" }), bad]);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "invalid_change", index: 1 });
    expect((await read(writeKey)).body.items).toEqual([]);
  });

  it("rejects the same key twice in one request", async () => {
    const { writeKey } = await newCalendar();
    const res = await write(writeKey, [day("2026-05-01", { o: "p1" }), day("2026-05-01", { o: "p2" })]);
    expect(res.status).toBe(400);
    expect(res.body.index).toBe(1);
  });

  it("refuses to grow a calendar beyond its item limit", async () => {
    const { writeKey } = await newCalendar();
    const id = (await env.DB.prepare("SELECT id FROM calendars").first()).id;
    // Fill the calendar right up to the limit directly in the database.
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 9999)
       INSERT INTO items (calendar_id, key, value, rev, deleted) SELECT ?1, 'x:' || i, '{}', 1, 0 FROM n`
    )
      .bind(id)
      .run();
    const res = await write(writeKey, [day("2026-05-01", { o: "p1" })]);
    expect(res.status).toBe(413);
    expect(res.body.error).toBe("calendar_full");
  });
});

describe("key rotation", () => {
  it("replaces the read key; the old one stops working, the write key keeps working", async () => {
    const { writeKey, readKey } = await newCalendar();
    const res = await api("POST", "/api/keys/rotate", { key: writeKey, body: { which: "read" } });
    expect(res.status).toBe(200);
    expect(Object.keys(res.body)).toEqual(["readKey"]);
    expect((await read(readKey)).status).toBe(401);
    expect((await read(res.body.readKey)).body.role).toBe("read");
    expect((await read(writeKey)).body.role).toBe("write");
  });

  it("replaces the write key; the old one stops working and the read key is untouched", async () => {
    const { writeKey, readKey } = await newCalendar();
    const res = await api("POST", "/api/keys/rotate", { key: writeKey, body: { which: "write" } });
    expect(Object.keys(res.body)).toEqual(["writeKey"]);
    expect((await read(writeKey)).status).toBe(401);
    expect((await read(res.body.writeKey)).body.role).toBe("write");
    expect((await read(readKey)).body.role).toBe("read");
  });

  it("keeps the data across a rotation", async () => {
    const { writeKey } = await newCalendar();
    await write(writeKey, [day("2026-05-01", { o: "p1" })]);
    const { body } = await api("POST", "/api/keys/rotate", { key: writeKey, body: { which: "write" } });
    expect((await read(body.writeKey)).body.items).toHaveLength(1);
  });

  it("rejects an unknown `which`", async () => {
    const { writeKey } = await newCalendar();
    const res = await api("POST", "/api/keys/rotate", { key: writeKey, body: { which: "admin" } });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_which");
  });
});

// The client proposes the new key (and keeps it before sending), so a lost
// response can't lock a parent out: the phone still knows the key the server
// may now expect and can try it.
describe("key rotation to a client-proposed key", () => {
  const rotate = (key, body) => api("POST", "/api/keys/rotate", { key, body });

  it("stores the proposed write key and answers with it", async () => {
    const { writeKey, readKey } = await newCalendar();
    const newKey = generateKey();
    const res = await rotate(writeKey, { which: "write", newKey });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ writeKey: newKey });
    expect((await read(writeKey)).status).toBe(401);
    expect((await read(newKey)).body.role).toBe("write");
    expect((await read(readKey)).body.role).toBe("read");
  });

  it("stores the proposed read key and answers with it", async () => {
    const { writeKey, readKey } = await newCalendar();
    const newKey = generateKey();
    const res = await rotate(writeKey, { which: "read", newKey });
    expect(res.body).toEqual({ readKey: newKey });
    expect((await read(readKey)).status).toBe(401);
    expect((await read(newKey)).body.role).toBe("read");
  });

  it.each([
    ["too short", "a".repeat(42)],
    ["too long", "a".repeat(44)],
    ["padded", `${"a".repeat(42)}=`],
    ["not base64url", `${"a".repeat(42)}+`],
    ["not a string", 42],
    ["null", null],
  ])("rejects a malformed key (%s) with 400 and changes nothing", async (_, newKey) => {
    const { writeKey } = await newCalendar();
    const res = await rotate(writeKey, { which: "write", newKey });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_key");
    expect((await read(writeKey)).body.role).toBe("write");
  });

  it("a retry with the old key after the rotation went through is refused (the old key is gone)", async () => {
    const { writeKey } = await newCalendar();
    const newKey = generateKey();
    await rotate(writeKey, { which: "write", newKey });
    expect((await rotate(writeKey, { which: "write", newKey })).status).toBe(401);
  });

  it("rotating the write key to the key in use is an idempotent no-op (retry after a lost response)", async () => {
    const { writeKey, readKey } = await newCalendar();
    await write(writeKey, [day("2026-05-01", { o: "p1" })]);
    const newKey = generateKey();
    const first = await rotate(writeKey, { which: "write", newKey });
    const retry = await rotate(newKey, { which: "write", newKey });
    expect(retry.status).toBe(200);
    expect(retry.body).toEqual(first.body);
    expect((await read(newKey)).body.items).toHaveLength(1);
    expect((await read(readKey)).body.role).toBe("read");
  });

  it("a retried read-key rotation (sent with the unchanged write key) answers the same", async () => {
    const { writeKey } = await newCalendar();
    const newKey = generateKey();
    const first = await rotate(writeKey, { which: "read", newKey });
    const retry = await rotate(writeKey, { which: "read", newKey });
    expect(retry.status).toBe(200);
    expect(retry.body).toEqual(first.body);
    expect((await read(newKey)).body.role).toBe("read");
  });

  it("a read key can't use the own-key no-op to rotate anything else", async () => {
    const { writeKey, readKey } = await newCalendar();
    // Its own key as the read key: a harmless no-op.
    expect((await rotate(readKey, { which: "read", newKey: readKey })).status).toBe(200);
    expect((await read(readKey)).body.role).toBe("read");
    // Anything else stays write-only.
    expect((await rotate(readKey, { which: "read", newKey: generateKey() })).status).toBe(403);
    expect((await rotate(readKey, { which: "write", newKey: readKey })).status).toBe(403);
    expect((await read(readKey)).body.role).toBe("read");
    expect((await read(writeKey)).body.role).toBe("write");
  });

  it("refuses a key that is another calendar's (409 key_taken), in either column", async () => {
    const a = await newCalendar();
    const b = await newCalendar();
    for (const [which, newKey] of [
      ["write", b.writeKey],
      ["write", b.readKey],
      ["read", b.writeKey],
      ["read", b.readKey],
    ]) {
      const res = await rotate(a.writeKey, { which, newKey });
      expect(res.status, `${which} -> other calendar's key`).toBe(409);
      expect(res.body.error).toBe("key_taken");
    }
    // Nothing moved on either side.
    expect((await read(a.writeKey)).body.role).toBe("write");
    expect((await read(a.readKey)).body.role).toBe("read");
    expect((await read(b.writeKey)).body.role).toBe("write");
    expect((await read(b.readKey)).body.role).toBe("read");
  });

  it("refuses to make the write and the read key of one calendar the same", async () => {
    const { writeKey, readKey } = await newCalendar();
    expect((await rotate(writeKey, { which: "write", newKey: readKey })).status).toBe(409);
    expect((await rotate(writeKey, { which: "read", newKey: writeKey })).status).toBe(409);
    expect((await read(readKey)).body.role).toBe("read");
    expect((await read(writeKey)).body.role).toBe("write");
  });

  it("without newKey the server still generates the key (older clients)", async () => {
    const { writeKey } = await newCalendar();
    const res = await rotate(writeKey, { which: "write" });
    expect(res.status).toBe(200);
    expect(res.body.writeKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await read(res.body.writeKey)).body.role).toBe("write");
  });
});

describe("a key only opens its own calendar", () => {
  it("cannot rotate or read another calendar's data", async () => {
    const a = await newCalendar();
    const b = await newCalendar();
    await write(a.writeKey, [day("2026-05-01", { o: "p1" })]);
    await api("POST", "/api/keys/rotate", { key: b.writeKey, body: { which: "read" } });
    expect((await read(a.readKey)).status).toBe(200);
    expect((await read(b.writeKey)).body.items).toEqual([]);
  });
});

describe("unexpected failures", () => {
  it("turns a database error into a generic 500 without leaking details", async () => {
    const { writeKey } = await newCalendar();
    await env.DB.prepare("ALTER TABLE items RENAME TO items_gone").run();
    try {
      const res = await read(writeKey);
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: "internal_error" });
    } finally {
      await env.DB.prepare("ALTER TABLE items_gone RENAME TO items").run();
    }
  });
});
