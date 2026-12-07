// The sync engine against the real worker + a real (local) D1 database.
// Each "device" is an engine with its own in-memory storage and its own
// fake app (adapter), so these tests cover what two phones would do.
const { test, expect } = require("@playwright/test");
const { createSyncEngine, buildLink, parseLinkHash } = require("../sync.js");

const API = "http://127.0.0.1:8787";

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

const settings = { p1Name: "Papa", p2Name: "Mama", p1Color: "#a3cf8f", p2Color: "#f7dd86" };

function device({ fetchImpl, choice = "theirs", storage = memoryStorage() } = {}) {
  const app = {
    data: {},
    applied: [],
    conflicts: [],
    busy: false,
    changes: 0,
  };
  const engine = createSyncEngine({
    apiBase: API,
    storage,
    fetchImpl,
    adapter: {
      snapshot: () => JSON.parse(JSON.stringify(app.data)),
      apply(items, options) {
        if (app.busy && !options.force) return false;
        if (options.replace) app.data = {};
        for (const { key, value } of items) {
          if (value === null) delete app.data[key];
          else app.data[key] = value;
        }
        app.applied.push(items.map((i) => i.key));
        return true;
      },
      async resolveConflicts(conflicts) {
        app.conflicts.push(conflicts);
        return typeof choice === "function" ? choice(conflicts) : choice;
      },
      onChange() {
        app.changes++;
      },
    },
  });
  return { app, engine, storage };
}

async function parentWithCalendar(initial = {}) {
  const a = device();
  a.app.data = initial;
  const keys = await a.engine.createCalendar();
  return { ...a, keys };
}

async function joined(keys, which = "write", options) {
  const d = device(options);
  await d.engine.join(which === "write" ? keys.writeKey : keys.readKey, which === "write" ? keys.readKey : null);
  return d;
}

test.describe("creating and joining", () => {
  test("uploads the existing local data when a calendar is created", async () => {
    const a = await parentWithCalendar({ "d:2026-05-01": { o: "p1" }, settings });
    expect(a.engine.isEnabled()).toBe(true);
    expect(a.engine.role()).toBe("write");
    const b = await joined(a.keys);
    expect(b.app.data).toEqual(a.app.data);
  });

  test("a second parent joins with the write key and can edit", async () => {
    const a = await parentWithCalendar({ "d:2026-05-01": { o: "p1" } });
    const b = await joined(a.keys);
    expect(b.engine.role()).toBe("write");
    expect(b.engine.readKey()).toBe(a.keys.readKey);
    b.app.data["d:2026-05-02"] = { o: "p2" };
    await b.engine.sync();
    await a.engine.sync();
    expect(a.app.data["d:2026-05-02"]).toEqual({ o: "p2" });
  });

  test("joining replaces whatever the device had before", async () => {
    const a = await parentWithCalendar({ "d:2026-05-01": { o: "p1" } });
    const b = device();
    b.app.data = { "d:2030-01-01": { o: "p2" } };
    await b.engine.join(a.keys.readKey);
    expect(b.app.data).toEqual({ "d:2026-05-01": { o: "p1" } });
  });

  test("a read-only device learns its role from the server", async () => {
    const a = await parentWithCalendar({ "d:2026-05-01": { o: "p1" } });
    const kid = await joined(a.keys, "read");
    expect(kid.engine.role()).toBe("read");
    expect(kid.engine.readKey()).toBeNull();
  });

  test("joining with an invalid key fails and leaves the device unchanged", async () => {
    const d = device();
    d.app.data = { "d:2026-05-01": { o: "p1" } };
    await expect(d.engine.join("A".repeat(43))).rejects.toMatchObject({ kind: "unauthorized" });
    expect(d.engine.isEnabled()).toBe(false);
    expect(d.app.data).toEqual({ "d:2026-05-01": { o: "p1" } });
  });

  test("leaving keeps the local data but stops syncing", async () => {
    const a = await parentWithCalendar({ "d:2026-05-01": { o: "p1" } });
    a.engine.leave();
    expect(a.engine.isEnabled()).toBe(false);
    expect(a.app.data).toEqual({ "d:2026-05-01": { o: "p1" } });
    await a.engine.sync(); // no-op, must not throw
  });
});

test.describe("propagating changes", () => {
  test("edits, additions and deletions reach the other devices", async () => {
    const a = await parentWithCalendar({ "d:2026-05-01": { o: "p1" }, "d:2026-05-02": { o: "p1" } });
    const kid = await joined(a.keys, "read");

    a.app.data["d:2026-05-01"] = { o: "p2" };
    delete a.app.data["d:2026-05-02"];
    a.app.data["d:2026-05-03"] = { o: "both", s: "p1", n: "Zoo" };
    await a.engine.sync();
    await kid.engine.sync();

    expect(kid.app.data).toEqual(a.app.data);
  });

  test("only the delta is applied on later syncs", async () => {
    const a = await parentWithCalendar({ "d:2026-05-01": { o: "p1" } });
    const kid = await joined(a.keys, "read");
    kid.app.applied.length = 0;
    a.app.data["d:2026-05-02"] = { o: "p2" };
    await a.engine.sync();
    await kid.engine.sync();
    expect(kid.app.applied).toEqual([["d:2026-05-02"]]);
    await kid.engine.sync();
    expect(kid.app.applied).toHaveLength(1);
  });

  test("a device does not re-apply its own pushed changes", async () => {
    const a = await parentWithCalendar({ "d:2026-05-01": { o: "p1" } });
    a.app.applied.length = 0;
    a.app.data["d:2026-05-02"] = { o: "p2" };
    await a.engine.sync();
    await a.engine.sync();
    expect(a.app.applied).toEqual([]);
  });

  test("a read-only device never pushes, even if its data differs", async () => {
    const a = await parentWithCalendar({ "d:2026-05-01": { o: "p1" } });
    const kid = await joined(a.keys, "read");
    kid.app.data["d:2026-05-09"] = { o: "p2" };
    await kid.engine.sync();
    const b = await joined(a.keys);
    expect(b.app.data["d:2026-05-09"]).toBeUndefined();
  });

  test("a deleted and re-created day syncs correctly", async () => {
    const a = await parentWithCalendar({ "d:2026-05-01": { o: "p1" } });
    const kid = await joined(a.keys, "read");
    delete a.app.data["d:2026-05-01"];
    await a.engine.sync();
    a.app.data["d:2026-05-01"] = { o: "p2" };
    await a.engine.sync();
    await kid.engine.sync();
    expect(kid.app.data["d:2026-05-01"]).toEqual({ o: "p2" });
  });

  test("uploads more items than fit in one request", async () => {
    const data = {};
    for (let i = 0; i < 450; i++) {
      const date = new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10);
      data[`d:${date}`] = { o: i % 2 ? "p1" : "p2" };
    }
    const a = await parentWithCalendar(data);
    const kid = await joined(a.keys, "read");
    expect(Object.keys(kid.app.data)).toHaveLength(450);
  });
});

test.describe("conflicts", () => {
  async function conflictSetup(choice) {
    const a = await parentWithCalendar({ "d:2026-05-10": { o: "p1" } });
    const b = await joined(a.keys, "write", { choice });
    // Both start from the same state, then edit the same day.
    a.app.data["d:2026-05-10"] = { o: "p2" };
    await a.engine.sync();
    b.app.data["d:2026-05-10"] = { o: "both", s: "p1" };
    return { a, b };
  }

  test("the later editor is asked, and can keep the other parent's version", async () => {
    const { a, b } = await conflictSetup("theirs");
    await b.engine.sync();
    expect(b.app.conflicts).toEqual([[{ key: "d:2026-05-10", mine: { o: "both", s: "p1" }, theirs: { o: "p2" } }]]);
    expect(b.app.data["d:2026-05-10"]).toEqual({ o: "p2" });
    await a.engine.sync();
    expect(a.app.data["d:2026-05-10"]).toEqual({ o: "p2" });
  });

  test("or overwrite it with their own", async () => {
    const { a, b } = await conflictSetup("mine");
    await b.engine.sync();
    expect(b.app.data["d:2026-05-10"]).toEqual({ o: "both", s: "p1" });
    await a.engine.sync();
    expect(a.app.data["d:2026-05-10"]).toEqual({ o: "both", s: "p1" });
  });

  test("is not asked again once resolved", async () => {
    const { b } = await conflictSetup("mine");
    await b.engine.sync();
    await b.engine.sync();
    expect(b.app.conflicts).toHaveLength(1);
  });

  test("edits to different days never conflict", async () => {
    const a = await parentWithCalendar({ "d:2026-05-01": { o: "p1" }, "d:2026-05-02": { o: "p1" } });
    const b = await joined(a.keys);
    a.app.data["d:2026-05-01"] = { o: "p2" };
    b.app.data["d:2026-05-02"] = { o: "p2" };
    await a.engine.sync();
    await b.engine.sync();
    await a.engine.sync();
    expect(a.app.conflicts).toEqual([]);
    expect(b.app.conflicts).toEqual([]);
    expect(a.app.data).toEqual(b.app.data);
  });

  test("a conflict against a deletion is reported with an empty 'theirs'", async () => {
    const a = await parentWithCalendar({ "d:2026-05-10": { o: "p1" } });
    const b = await joined(a.keys, "write", { choice: "theirs" });
    delete a.app.data["d:2026-05-10"];
    await a.engine.sync();
    b.app.data["d:2026-05-10"] = { o: "p2" };
    await b.engine.sync();
    expect(b.app.conflicts[0][0].theirs).toBeNull();
    expect(b.app.data["d:2026-05-10"]).toBeUndefined();
  });

  test("a pull never overwrites an unsent local edit, and the conflict surfaces on the next push", async () => {
    const a = await parentWithCalendar({ "d:2026-05-10": { o: "p1" } });
    let online = true;
    const flaky = (...args) => (online ? fetch(...args) : Promise.reject(new TypeError("offline")));
    const b = await joined(a.keys, "write", { fetchImpl: flaky, choice: "mine" });

    a.app.data["d:2026-05-10"] = { o: "p2" };
    await a.engine.sync();

    // B edits the same day while offline, then comes back online.
    b.app.data["d:2026-05-10"] = { o: "both", s: "p1" };
    online = false;
    await b.engine.sync();
    expect(b.engine.status().state).toBe("offline");
    expect(b.app.data["d:2026-05-10"]).toEqual({ o: "both", s: "p1" });
    online = true;
    await b.engine.sync();
    expect(b.app.conflicts).toHaveLength(1);
    expect(b.app.data["d:2026-05-10"]).toEqual({ o: "both", s: "p1" });
  });
});

test.describe("failure handling", () => {
  test("offline: edits are kept and pushed once the connection is back", async () => {
    let online = true;
    const flaky = (...args) => (online ? fetch(...args) : Promise.reject(new TypeError("offline")));
    const a = device({ fetchImpl: flaky });
    a.app.data = { "d:2026-05-01": { o: "p1" } };
    const keys = await a.engine.createCalendar();

    online = false;
    a.app.data["d:2026-05-02"] = { o: "p2" };
    await a.engine.sync();
    expect(a.engine.status().state).toBe("offline");

    online = true;
    await a.engine.sync();
    expect(a.engine.status().state).toBe("idle");
    const kid = await joined(keys, "read");
    expect(kid.app.data["d:2026-05-02"]).toEqual({ o: "p2" });
  });

  test("a rotated read key locks the old kid link out", async () => {
    const a = await parentWithCalendar({ "d:2026-05-01": { o: "p1" } });
    const kid = await joined(a.keys, "read");
    const fresh = await a.engine.rotateReadKey();
    expect(a.engine.readKey()).toBe(fresh);
    await kid.engine.sync();
    expect(kid.engine.status().state).toBe("unauthorized");
    // The new link works, and the parent is unaffected.
    const kid2 = await joined({ readKey: fresh }, "read");
    expect(kid2.app.data["d:2026-05-01"]).toEqual({ o: "p1" });
    await a.engine.sync();
    expect(a.engine.status().state).toBe("idle");
  });

  test("a rotated write key locks the other parent out", async () => {
    const a = await parentWithCalendar({ "d:2026-05-01": { o: "p1" } });
    const b = await joined(a.keys);
    const fresh = await a.engine.rotateWriteKey();
    expect(a.engine.key()).toBe(fresh);
    await b.engine.sync();
    expect(b.engine.status().state).toBe("unauthorized");
  });

  test("a server error is reported without losing local edits", async () => {
    const a = device({ fetchImpl: async () => new Response("{}", { status: 500 }) });
    a.storage.setItem("kk.sync", JSON.stringify({ key: "A".repeat(43), role: "write", rev: 0, revs: {}, base: {} }));
    a.app.data = { "d:2026-05-01": { o: "p1" } };
    await a.engine.sync();
    expect(a.engine.status()).toMatchObject({ state: "error", error: 500 });
    expect(a.app.data).toEqual({ "d:2026-05-01": { o: "p1" } });
  });

  test("a busy app defers remote changes until later", async () => {
    const a = await parentWithCalendar({ "d:2026-05-01": { o: "p1" } });
    const kid = await joined(a.keys, "read");
    a.app.data["d:2026-05-02"] = { o: "p2" };
    await a.engine.sync();
    kid.app.busy = true;
    await kid.engine.sync();
    expect(kid.app.data["d:2026-05-02"]).toBeUndefined();
    kid.app.busy = false;
    await kid.engine.sync();
    expect(kid.app.data["d:2026-05-02"]).toEqual({ o: "p2" });
  });

  test("survives corrupt stored sync state", async () => {
    const d = device();
    d.storage.setItem("kk.sync", "{not json");
    expect(d.engine.isEnabled()).toBe(false);
    d.storage.setItem("kk.sync", "42");
    expect(d.engine.isEnabled()).toBe(false);
  });

  test("api() refuses to run without a calendar", async () => {
    const d = device();
    await expect(d.engine.api("POST", "/api/handovers", {})).rejects.toMatchObject({ kind: "not_enabled" });
  });

  test("concurrent sync() calls never overlap and still pick up late edits", async () => {
    const a = await parentWithCalendar({ "d:2026-05-01": { o: "p1" } });
    a.app.data["d:2026-05-02"] = { o: "p2" };
    const first = a.engine.sync();
    a.app.data["d:2026-05-03"] = { o: "p2" };
    const second = a.engine.sync();
    await Promise.all([first, second]);
    const kid = await joined(a.keys, "read");
    expect(Object.keys(kid.app.data).sort()).toEqual(["d:2026-05-01", "d:2026-05-02", "d:2026-05-03"]);
  });
});

test.describe("resetting the parent link", () => {
  test("this device keeps working with the new write key; the read key is unchanged", async () => {
    const a = await parentWithCalendar({ "d:2026-05-01": { o: "p1" } });
    const fresh = await a.engine.rotateWriteKey();
    expect(fresh).not.toBe(a.keys.writeKey);
    // Persisted, so the next app start uses it too.
    const stored = JSON.parse(a.storage.getItem("kk.sync"));
    expect(stored).toMatchObject({ key: fresh, role: "write", readKey: a.keys.readKey });
    expect(stored.base["d:2026-05-01"]).toEqual({ o: "p1" });
    a.app.data["d:2026-05-02"] = { o: "p2" };
    await a.engine.sync();
    expect(a.engine.status().state).toBe("idle");
    // ...and push/handover calls go out with the new key.
    expect((await a.engine.api("POST", "/api/handovers", { handovers: [] })).ok).toBe(true);
    const kid = await joined(a.keys, "read");
    expect(kid.app.data["d:2026-05-02"]).toEqual({ o: "p2" });
  });

  test("a sync still in flight with the old key doesn't end as 'unauthorized'", async () => {
    let release;
    const gate = new Promise((r) => (release = r));
    let holdNext = false;
    const slowFetch = async (url, init) => {
      if (holdNext && url.includes("/api/changes")) {
        holdNext = false;
        await gate;
      }
      return fetch(url, init);
    };
    const a = device({ fetchImpl: slowFetch });
    a.app.data = { "d:2026-05-01": { o: "p1" } };
    const keys = await a.engine.createCalendar();
    a.app.data["d:2026-05-02"] = { o: "p2" };
    holdNext = true;
    const running = a.engine.sync(); // its POST waits at the gate with the old key
    await new Promise((r) => setTimeout(r, 50));
    await a.engine.rotateWriteKey();
    release();
    await running;
    expect(a.engine.status().state).toBe("idle");
    const kid = await joined(keys, "read");
    expect(kid.app.data["d:2026-05-02"]).toEqual({ o: "p2" });
  });

  test("the other parent is rejected, remembers it, and re-joins with the new link", async () => {
    const a = await parentWithCalendar({ "d:2026-05-01": { o: "p1" } });
    const b = await joined(a.keys);
    const fresh = await a.engine.rotateWriteKey();
    await b.engine.sync();
    expect(b.engine.status().state).toBe("unauthorized");
    expect(b.engine.wasRejected()).toBe(true);
    // Survives an app restart (same storage, new engine).
    expect(device({ storage: b.storage }).engine.wasRejected()).toBe(true);

    await b.engine.join(fresh, a.keys.readKey);
    expect(b.engine.wasRejected()).toBe(false);
    expect(b.engine.key()).toBe(fresh);
    b.app.data["d:2026-05-03"] = { o: "both" };
    await b.engine.sync();
    expect(b.engine.status().state).toBe("idle");
    await a.engine.sync();
    expect(a.app.data["d:2026-05-03"]).toEqual({ o: "both" });
  });
});

test.describe("deleting the online calendar", () => {
  test("deletes it for everyone; this device leaves but keeps its entries", async () => {
    const a = await parentWithCalendar({ "d:2026-05-01": { o: "p1" } });
    const b = await joined(a.keys);
    const kid = await joined(a.keys, "read");
    await a.engine.deleteCalendar();
    expect(a.engine.isEnabled()).toBe(false);
    expect(a.storage.getItem("kk.sync")).toBeNull();
    expect(a.app.data).toEqual({ "d:2026-05-01": { o: "p1" } });
    for (const other of [b, kid]) {
      await other.engine.sync();
      expect(other.engine.status().state).toBe("unauthorized");
      expect(other.app.data).toEqual({ "d:2026-05-01": { o: "p1" } });
    }
    // The old links can't be joined any more.
    await expect(device().engine.join(a.keys.writeKey)).rejects.toMatchObject({ kind: "unauthorized" });
  });

  test("offline: fails and nothing changes on the device", async () => {
    let online = true;
    const flaky = (...args) => (online ? fetch(...args) : Promise.reject(new TypeError("offline")));
    const a = device({ fetchImpl: flaky });
    a.app.data = { "d:2026-05-01": { o: "p1" } };
    const keys = await a.engine.createCalendar();
    online = false;
    await expect(a.engine.deleteCalendar()).rejects.toMatchObject({ kind: "offline" });
    expect(a.engine.key()).toBe(keys.writeKey);
    online = true;
    await a.engine.sync();
    expect(a.engine.status().state).toBe("idle");
  });

  test("a read-only device can't delete it (403)", async () => {
    const a = await parentWithCalendar({ "d:2026-05-01": { o: "p1" } });
    const kid = await joined(a.keys, "read");
    await expect(kid.engine.deleteCalendar()).rejects.toMatchObject({ kind: "error", status: 403 });
    expect(kid.engine.isEnabled()).toBe(true);
    await a.engine.sync();
    expect(a.engine.status().state).toBe("idle");
  });
});

test.describe("links", () => {
  const W = "w".repeat(43);
  const R = "r".repeat(43);

  test("round-trips parent and kid links through the URL fragment", () => {
    const parent = buildLink("https://apartogether.de/", { key: W, readKey: R });
    expect(parent).toBe(`https://apartogether.de/#k=${W}&r=${R}`);
    expect(parseLinkHash(new URL(parent).hash)).toEqual({ key: W, readKey: R });
    const kid = buildLink("https://apartogether.de/", { key: R });
    expect(parseLinkHash(new URL(kid).hash)).toEqual({ key: R, readKey: null });
  });

  test("rejects anything that isn't a well-formed key", () => {
    for (const hash of ["", "#share=abc", "#k=", "#k=short", `#k=${W}&r=short`, `#k=${W}x`, `#x=${W}`]) {
      expect(parseLinkHash(hash)).toBeNull();
    }
  });
});
