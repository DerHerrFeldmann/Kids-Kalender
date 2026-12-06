import { describe, expect, it } from "vitest";
import { day, newCalendar, read, write } from "./helpers.js";

const DAY = "d:2026-05-10";
const change = (value, baseRev = 0) => ({ key: DAY, value, baseRev });

describe("applying changes", () => {
  it("applies new items and bumps the revision once per request", async () => {
    const { writeKey } = await newCalendar();
    const res = await write(writeKey, [day("2026-05-01", { o: "p1" }), day("2026-05-02", { o: "p2" })]);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ rev: 1, applied: ["d:2026-05-01", "d:2026-05-02"], conflicts: [] });
    const second = await write(writeKey, [day("2026-05-03", { o: "p1" })]);
    expect(second.body.rev).toBe(2);
  });

  it("stamps every item of a request with that request's revision", async () => {
    const { writeKey } = await newCalendar();
    await write(writeKey, [day("2026-05-01", { o: "p1" })]);
    await write(writeKey, [day("2026-05-02", { o: "p1" }), day("2026-05-03", { o: "p1" })]);
    const revs = (await read(writeKey)).body.items.map((i) => [i.key, i.rev]);
    expect(revs).toEqual([
      ["d:2026-05-01", 1],
      ["d:2026-05-02", 2],
      ["d:2026-05-03", 2],
    ]);
  });

  it("lets a client update an item it has seen at its current revision", async () => {
    const { writeKey } = await newCalendar();
    const first = await write(writeKey, [change({ o: "p1" })]);
    const update = await write(writeKey, [change({ o: "p2" }, first.body.rev)]);
    expect(update.body.applied).toEqual([DAY]);
    expect((await read(writeKey)).body.items[0].value).toEqual({ o: "p2" });
  });

  it("stores the normalized value, not the raw input", async () => {
    const { writeKey } = await newCalendar();
    await write(writeKey, [change({ n: "  Zoo  ", o: "p1", junk: 1 })]);
    expect((await read(writeKey)).body.items[0].value).toEqual({ o: "p1", n: "Zoo" });
  });
});

describe("conflicts", () => {
  it("rejects a change based on an outdated revision and returns the current state", async () => {
    const { writeKey } = await newCalendar();
    const created = await write(writeKey, [change({ o: "p1" })]);
    // Parent B (still at the created revision) edits first...
    await write(writeKey, [change({ o: "p2" }, created.body.rev)]);
    // ...so parent A, who also saw only the created revision, collides.
    const stale = await write(writeKey, [change({ o: "both", s: "p1" }, created.body.rev)]);
    expect(stale.status).toBe(200);
    expect(stale.body.applied).toEqual([]);
    expect(stale.body.conflicts).toEqual([{ key: DAY, value: { o: "p2" }, rev: 2, deleted: false }]);
    expect((await read(writeKey)).body.items[0].value).toEqual({ o: "p2" });
  });

  it("treats creating an item somebody else already created as a conflict", async () => {
    const { writeKey } = await newCalendar();
    await write(writeKey, [change({ o: "p1" })]);
    const res = await write(writeKey, [change({ o: "p2" }, 0)]);
    expect(res.body.conflicts.map((c) => c.key)).toEqual([DAY]);
  });

  it("reports a conflict against a deletion as a tombstone", async () => {
    const { writeKey } = await newCalendar();
    const created = await write(writeKey, [change({ o: "p1" })]);
    await write(writeKey, [change(null, created.body.rev)]);
    const res = await write(writeKey, [change({ o: "p2" }, created.body.rev)]);
    expect(res.body.conflicts).toEqual([{ key: DAY, value: null, rev: 2, deleted: true }]);
  });

  it("applies the non-conflicting part of a batch and only reports the conflicting item", async () => {
    const { writeKey } = await newCalendar();
    const created = await write(writeKey, [change({ o: "p1" })]);
    await write(writeKey, [change({ o: "p2" }, created.body.rev)]);
    const res = await write(writeKey, [
      change({ o: "both", s: "p2" }, created.body.rev),
      day("2026-05-11", { o: "p1" }),
    ]);
    expect(res.body.applied).toEqual(["d:2026-05-11"]);
    expect(res.body.conflicts.map((c) => c.key)).toEqual([DAY]);
    const items = (await read(writeKey)).body.items;
    expect(items.find((i) => i.key === "d:2026-05-11").value).toEqual({ o: "p1" });
  });

  it("does not conflict when two parents edit different days", async () => {
    const { writeKey } = await newCalendar();
    const a = await write(writeKey, [day("2026-05-01", { o: "p1" })]);
    const b = await write(writeKey, [day("2026-05-02", { o: "p2" })]);
    expect(a.body.conflicts).toEqual([]);
    expect(b.body.conflicts).toEqual([]);
  });

  it("overwrites a conflicting item when `force` is set", async () => {
    const { writeKey } = await newCalendar();
    const created = await write(writeKey, [change({ o: "p1" })]);
    await write(writeKey, [change({ o: "p2" }, created.body.rev)]);
    const forced = await write(writeKey, [change({ o: "both", s: "p1" }, created.body.rev)], { force: true });
    expect(forced.body.applied).toEqual([DAY]);
    expect(forced.body.conflicts).toEqual([]);
    expect((await read(writeKey)).body.items[0].value).toEqual({ o: "both", s: "p1" });
  });

  it("only honors `force` when it is exactly true", async () => {
    const { writeKey } = await newCalendar();
    const created = await write(writeKey, [change({ o: "p1" })]);
    await write(writeKey, [change({ o: "p2" }, created.body.rev)]);
    const res = await write(writeKey, [change({ o: "both", s: "p1" }, created.body.rev)], { force: "true" });
    expect(res.body.conflicts).toHaveLength(1);
  });

  it("does not bump the revision of an item that lost the check", async () => {
    const { writeKey } = await newCalendar();
    const created = await write(writeKey, [change({ o: "p1" })]);
    await write(writeKey, [change({ o: "p2" }, created.body.rev)]);
    await write(writeKey, [change({ o: "both", s: "p1" }, created.body.rev)]);
    expect((await read(writeKey)).body.items[0].rev).toBe(2);
  });
});

describe("retries", () => {
  it("accepts a retried request whose response was lost (same value, stale baseRev)", async () => {
    const { writeKey } = await newCalendar();
    const body = [change({ o: "p1", n: "Zoo" }, 0)];
    const first = await write(writeKey, body);
    const retry = await write(writeKey, body);
    expect(first.body.applied).toEqual([DAY]);
    expect(retry.body.applied).toEqual([DAY]);
    expect(retry.body.conflicts).toEqual([]);
    expect((await read(writeKey)).body.items).toHaveLength(1);
  });

  it("accepts a retried deletion", async () => {
    const { writeKey } = await newCalendar();
    const created = await write(writeKey, [change({ o: "p1" })]);
    const del = [change(null, created.body.rev)];
    await write(writeKey, del);
    const retry = await write(writeKey, del);
    expect(retry.body.conflicts).toEqual([]);
  });
});

describe("deletions", () => {
  it("keeps a tombstone so other devices learn about the deletion", async () => {
    const { writeKey, readKey } = await newCalendar();
    const created = await write(writeKey, [change({ o: "p1" })]);
    await write(writeKey, [change(null, created.body.rev)]);
    const delta = await read(readKey, created.body.rev);
    expect(delta.body.items).toEqual([{ key: DAY, value: null, rev: 2, deleted: true }]);
  });

  it("omits tombstones from a first full sync", async () => {
    const { writeKey, readKey } = await newCalendar();
    const created = await write(writeKey, [change({ o: "p1" }), day("2026-05-11", { o: "p2" })]);
    await write(writeKey, [change(null, created.body.rev)]);
    expect((await read(readKey)).body.items.map((i) => i.key)).toEqual(["d:2026-05-11"]);
  });

  it("allows re-creating a deleted day", async () => {
    const { writeKey } = await newCalendar();
    const created = await write(writeKey, [change({ o: "p1" })]);
    const deleted = await write(writeKey, [change(null, created.body.rev)]);
    const again = await write(writeKey, [change({ o: "p2" }, deleted.body.rev)]);
    expect(again.body.applied).toEqual([DAY]);
    expect((await read(writeKey)).body.items[0]).toMatchObject({ value: { o: "p2" }, deleted: false });
  });

  it("accepts deleting a day that never existed", async () => {
    const { writeKey } = await newCalendar();
    const res = await write(writeKey, [change(null)]);
    expect(res.body.applied).toEqual([DAY]);
  });
});

describe("settings", () => {
  it("syncs like any other item", async () => {
    const { writeKey, readKey } = await newCalendar();
    const settings = { p1Name: "Papa", p2Name: "Mama", p1Color: "#a3cf8f", p2Color: "#f7dd86" };
    await write(writeKey, [{ key: "settings", value: settings, baseRev: 0 }]);
    expect((await read(readKey)).body.items[0]).toMatchObject({ key: "settings", value: settings });
  });
});

describe("concurrency", () => {
  it("lets exactly one of many simultaneous creators of the same day win", async () => {
    const { writeKey } = await newCalendar();
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => write(writeKey, [change({ o: "p1", n: `writer ${i}` }, 0)]))
    );
    const winners = results.filter((r) => r.body.applied.length === 1);
    const losers = results.filter((r) => r.body.conflicts.length === 1);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(11);
    // Every loser is told the winning value.
    const stored = (await read(writeKey)).body.items[0].value;
    for (const loser of losers) expect(loser.body.conflicts[0].value).toEqual(stored);
  });

  it("never loses or duplicates a revision under parallel writes to different days", async () => {
    const { writeKey } = await newCalendar();
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        write(writeKey, [day(`2026-06-${String(i + 1).padStart(2, "0")}`, { o: "p1" })])
      )
    );
    expect(results.every((r) => r.body.applied.length === 1)).toBe(true);
    const { body } = await read(writeKey);
    expect(body.rev).toBe(20);
    expect(body.items).toHaveLength(20);
    // Each request got its own revision, with no two sharing one.
    expect(new Set(body.items.map((i) => i.rev)).size).toBe(20);
  });
});

describe("two devices end to end", () => {
  it("converges: B sees A's edits via its stored revision, then both see the resolution", async () => {
    const { writeKey, readKey } = await newCalendar();

    // Parent A paints a few days.
    await write(writeKey, [day("2026-05-01", { o: "p1" }), day("2026-05-02", { o: "p1" })]);

    // The child's read-only phone syncs and remembers revision 1.
    const firstSync = await read(readKey);
    expect(firstSync.body.items).toHaveLength(2);

    // A changes one day and removes another.
    await write(writeKey, [
      { key: "d:2026-05-01", value: { o: "p2" }, baseRev: 1 },
      { key: "d:2026-05-02", value: null, baseRev: 1 },
    ]);

    // The child's phone fetches only the delta since its last revision.
    const delta = await read(readKey, firstSync.body.rev);
    expect(delta.body.items.map((i) => [i.key, i.deleted, i.value])).toEqual([
      ["d:2026-05-01", false, { o: "p2" }],
      ["d:2026-05-02", true, null],
    ]);
    expect(delta.body.rev).toBe(2);
  });
});
