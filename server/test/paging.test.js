// GET /api/changes in pages (`limit`), for big calendars: one invocation
// should not parse and serialise up to 10,000 items. Without `limit` the
// answer is unchanged (older clients).
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { MAX_CHANGES_PAGE, MAX_CHANGES_PER_REQUEST } from "../src/limits.js";
import { api, newCalendar, write } from "./helpers.js";

const dayKey = (i) => `d:${new Date(Date.UTC(2000, 0, 1) + i * 86400000).toISOString().slice(0, 10)}`;

// Writes `sizes[k]` days per request (one revision per request), starting at day `offset`.
async function writeGroups(writeKey, sizes, offset = 0) {
  let next = offset;
  for (const size of sizes) {
    const changes = [];
    for (let i = 0; i < size; i++) changes.push({ key: dayKey(next++), value: { o: "p1" }, baseRev: 0 });
    const res = await write(writeKey, changes);
    if (res.status !== 200) throw new Error(`seed failed: ${res.status}`);
  }
  return next;
}

const get = (key, query) => api("GET", `/api/changes?${query}`, { key });

// Follows the pages the way the client does; returns them all.
async function allPages(key, since, limit) {
  const pages = [];
  for (;;) {
    const res = await get(key, `since=${since}&limit=${limit}`);
    expect(res.status).toBe(200);
    pages.push(res.body);
    if (!res.body.hasMore) return pages;
    since = res.body.cursor;
  }
}

describe("paged changes", () => {
  it(`splits a calendar of more than ${MAX_CHANGES_PAGE} items into whole-revision pages`, async () => {
    const { writeKey } = await newCalendar();
    // 1250 items: six full requests and a small one.
    await writeGroups(writeKey, [...Array(6).fill(MAX_CHANGES_PER_REQUEST), 50]);
    const full = (await get(writeKey, "since=0")).body;
    expect(full.items).toHaveLength(1250);
    expect(Object.keys(full).sort()).toEqual(["items", "rev", "role"]); // old shape, no paging fields

    const pages = await allPages(writeKey, 0, MAX_CHANGES_PAGE);
    expect(pages.map((p) => p.items.length)).toEqual([1000, 250]);
    expect(pages[0]).toMatchObject({ role: "write", hasMore: true, cursor: 5, rev: 5 });
    expect(pages[1]).toMatchObject({ role: "write", hasMore: false, cursor: 7, rev: 7 });
    expect(pages.flatMap((p) => p.items)).toEqual(full.items);
  });

  it("clamps the page size and rejects nonsense", async () => {
    const { writeKey } = await newCalendar();
    await writeGroups(writeKey, [3]);
    expect((await get(writeKey, "since=0&limit=999999")).body).toMatchObject({ hasMore: false, rev: 1 });
    for (const bad of ["0", "-1", "abc", "1.5", ""]) {
      const res = await get(writeKey, `since=0&limit=${bad}`);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("invalid_limit");
    }
  });

  it("never splits the items of one revision, even when a revision is larger than the page", async () => {
    const { writeKey } = await newCalendar();
    await writeGroups(writeKey, [3, 12, 1]);
    const pages = await allPages(writeKey, 0, 5);
    expect(pages.map((p) => p.items.length)).toEqual([15, 1]);
    expect(pages.map((p) => p.cursor)).toEqual([2, 3]);
  });

  it("an empty calendar or an up-to-date client gets one empty last page", async () => {
    const { writeKey } = await newCalendar();
    expect((await get(writeKey, "since=0&limit=10")).body).toEqual({
      role: "write",
      rev: 0,
      items: [],
      hasMore: false,
      cursor: 0,
    });
    await writeGroups(writeKey, [2]);
    expect((await get(writeKey, "since=1&limit=10")).body).toMatchObject({ rev: 1, items: [], hasMore: false, cursor: 1 });
  });

  it("pages over deletions too, and only later pages carry tombstones (as with since > 0)", async () => {
    const { writeKey } = await newCalendar();
    await writeGroups(writeKey, [4, 4]); // revs 1, 2
    await write(writeKey, [{ key: dayKey(0), value: null, baseRev: 1 }]); // rev 3: tombstone
    const pages = await allPages(writeKey, 0, 3);
    expect(pages.map((p) => p.items.map((i) => [i.key, i.rev, i.deleted]))).toEqual([
      [
        [dayKey(1), 1, false],
        [dayKey(2), 1, false],
        [dayKey(3), 1, false],
      ],
      [4, 5, 6, 7].map((i) => [dayKey(i), 2, false]),
      [[dayKey(0), 3, true]],
    ]);
    expect(pages.at(-1)).toMatchObject({ rev: 3, hasMore: false });
  });

  // A property over many random shapes: following the pages from any
  // starting revision yields exactly the unpaged answer's live items, in
  // order, plus at most tombstones; every page starts after the previous
  // cursor, ends on a whole revision; the last one reports the calendar's
  // revision. (Small deterministic generator: the server has no PBT library.)
  it("following the pages always adds up to the unpaged answer", async () => {
    let seed = 7;
    const random = (n) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    for (let round = 0; round < 12; round++) {
      const { writeKey } = await newCalendar();
      const sizes = Array.from({ length: 1 + random(6) }, () => 1 + random(9));
      const total = await writeGroups(writeKey, sizes);
      // Rewrite or delete a few existing days in later revisions.
      for (let k = random(3); k > 0; k--) {
        const i = random(total);
        await write(writeKey, [{ key: dayKey(i), value: random(2) ? null : { o: "p2" }, baseRev: 0 }], { force: true });
      }
      const { rev } = (await get(writeKey, "since=0")).body;
      const since = random(rev + 1);
      const limit = 1 + random(8);
      const unpaged = (await get(writeKey, `since=${since}`)).body;
      const pages = await allPages(writeKey, since, limit);
      let previous = since;
      for (const page of pages) {
        for (const item of page.items) expect(item.rev).toBeGreaterThan(previous);
        if (page.hasMore) {
          const next = (await get(writeKey, `since=${page.cursor}`)).body.items;
          expect(next.every((i) => i.rev > page.cursor)).toBe(true);
          expect(page.items.at(-1).rev).toBe(page.cursor);
          expect(page.rev).toBe(page.cursor);
        }
        previous = page.cursor;
      }
      expect(pages.at(-1).rev).toBe(rev);
      const paged = pages.flatMap((p) => p.items);
      const live = (items) => items.filter((i) => !i.deleted);
      expect(live(paged)).toEqual(live(unpaged.items));
      // Since > 0 the unpaged answer has tombstones too: then they match exactly.
      if (since > 0) expect(paged).toEqual(unpaged.items);
    }
  });
});

describe("query plans", () => {
  const plan = async (sql, ...params) =>
    (await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...params).all()).results.map((r) => r.detail).join(" | ");

  it("the changes-since page and its boundary use the (calendar_id, rev) index", async () => {
    const changed = "FROM items WHERE calendar_id = ?1 AND rev > ?2 AND (?2 > 0 OR deleted = 0)";
    const boundary = `(SELECT rev ${changed} ORDER BY rev LIMIT 1 OFFSET ?3 - 1)`;
    const detail = await plan(
      `SELECT key, value, rev, deleted ${changed} AND rev <= COALESCE(${boundary}, 9007199254740991) ORDER BY rev, key`,
      1,
      0,
      10
    );
    // Bounded on both sides: a page reads its own rows, not the rest of the calendar.
    expect(detail).toMatch(/SEARCH items USING INDEX items_by_rev \(calendar_id=\? AND rev>\? AND rev<\?\)/);
    expect(detail).not.toMatch(/SCAN items/);
  });

  it("the expiry delete uses calendars_by_last_active instead of scanning", async () => {
    const detail = await plan("DELETE FROM calendars WHERE last_active_at < ?1", "2026-01-01");
    expect(detail).toMatch(/SEARCH calendars USING (COVERING )?INDEX calendars_by_last_active \(last_active_at<\?\)/);
  });

  it("the push due-selection looks calendars up by primary key (scanning subscriptions is inherent)", async () => {
    const detail = await plan(
      `SELECT s.id FROM push_subscriptions s JOIN calendars c ON c.id = s.calendar_id
       WHERE s.last_notified_slot IS NOT ?1 AND COALESCE(c.handovers_synced_at, c.created_at) >= ?2
       ORDER BY s.last_notified_slot IS NOT NULL, s.last_notified_slot, s.rowid LIMIT ?3`,
      "s",
      "2026-01-01",
      40
    );
    // Every subscription has to be looked at to find the due ones (an
    // inequality on the slot), so an index on it would not avoid the scan.
    expect(detail).toMatch(/SCAN s/);
    expect(detail).toMatch(/SEARCH c USING INTEGER PRIMARY KEY/);
  });
});
