// The sync engine against the real worker + a real (local) D1 database.
// Each "device" is an engine with its own in-memory storage and its own
// fake app (adapter), so these tests cover what two phones would do.
const { test, expect } = require("@playwright/test");
const { createSyncEngine, buildLink, parseLinkHash } = require("../sync.js");

const { API_BASE: API } = require("./support/env");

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

// The device makes the new key itself and saves it as pending before asking
// the server, so a lost response can't lock it out of its own calendar.
test.describe("key rotation survives a lost response", () => {
  const stored = (d) => JSON.parse(d.storage.getItem("kk.sync"));

  /**
   * A parent whose network can be cut. `net.mode`: "ok"; "lose" (the server
   * handles the rotate request but its answer is lost, then the network is
   * fine again); "lose-then-offline" (answer lost, then no network);
   * "offline" (nothing reaches the server).
   */
  async function flakyParent() {
    const storage = memoryStorage();
    const net = { mode: "ok", rotates: [] };
    const fetchImpl = async (url, init) => {
      const isRotate = url.endsWith("/api/keys/rotate");
      if (isRotate) net.rotates.push({ init, storedAtSend: JSON.parse(storage.getItem("kk.sync")) });
      if (net.mode === "offline") throw new TypeError("offline");
      const res = await fetch(url, init);
      if (isRotate && net.mode.startsWith("lose")) {
        net.mode = net.mode === "lose" ? "ok" : "offline";
        throw new TypeError("connection lost");
      }
      return res;
    };
    const a = device({ fetchImpl, storage });
    a.app.data = { "d:2026-05-01": { o: "p1" } };
    const keys = await a.engine.createCalendar();
    return { ...a, keys, net };
  }

  test("the new key is generated on the device, saved as pending, then sent", async () => {
    const a = await flakyParent();
    const key = await a.engine.rotateWriteKey();
    const [sent] = a.net.rotates;
    expect(JSON.parse(sent.init.body)).toEqual({ which: "write", newKey: key });
    expect(sent.init.headers.Authorization).toBe(`Bearer ${a.keys.writeKey}`);
    expect(sent.storedAtSend).toMatchObject({ key: a.keys.writeKey, pendingWriteKey: key });
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(stored(a)).toMatchObject({ key, pendingWriteKey: null });
  });

  test("lost response, network fine right after: the reset still succeeds in place", async () => {
    const a = await flakyParent();
    a.net.mode = "lose";
    const key = await a.engine.rotateWriteKey();
    expect(stored(a)).toMatchObject({ key, pendingWriteKey: null });
    await a.engine.sync();
    expect(a.engine.status().state).toBe("idle");
  });

  test("after a lost response the next start adopts the pending key and syncs", async () => {
    const a = await flakyParent();
    const b = await joined(a.keys);
    a.net.mode = "lose-then-offline";
    await expect(a.engine.rotateWriteKey()).rejects.toMatchObject({ kind: "offline" });
    const pending = stored(a).pendingWriteKey;
    expect(stored(a).key).toBe(a.keys.writeKey);
    // The server did switch: the old key is refused now.
    expect((await fetch(`${API}/api/changes?since=0`, { headers: { Authorization: `Bearer ${a.keys.writeKey}` } })).status).toBe(401);

    // App restart, network back.
    const recovered = [];
    const engine2 = createSyncEngine({
      apiBase: API,
      storage: a.storage,
      adapter: {
        snapshot: () => JSON.parse(JSON.stringify(a.app.data)),
        apply: () => true,
        resolveConflicts: async () => "theirs",
        onChange() {},
        onKeyRecovered: (which) => recovered.push(which),
      },
    });
    a.app.data["d:2026-05-02"] = { o: "p2" };
    await engine2.sync();
    expect(engine2.status().state).toBe("idle");
    expect(engine2.key()).toBe(pending);
    expect(stored(a).pendingWriteKey).toBeNull();
    expect(recovered).toEqual(["write"]);
    // The edit made it to the server with the new key.
    const kid = await joined(a.keys, "read");
    expect(kid.app.data["d:2026-05-02"]).toEqual({ o: "p2" });
    // The other parent is locked out, as with any reset.
    await b.engine.sync();
    expect(b.engine.status().state).toBe("unauthorized");
  });

  test("a pending key the server never got is dropped; the old key keeps working", async () => {
    const a = await flakyParent();
    a.net.mode = "offline"; // the request never reaches the server
    await expect(a.engine.rotateWriteKey()).rejects.toMatchObject({ kind: "offline" });
    expect(stored(a).pendingWriteKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    a.net.mode = "ok";
    await a.engine.sync();
    expect(a.engine.status().state).toBe("idle");
    expect(stored(a)).toMatchObject({ key: a.keys.writeKey, pendingWriteKey: null });
  });

  test("a new reset first settles an undecided one, so the valid key is never overwritten", async () => {
    const a = await flakyParent();
    a.net.mode = "lose-then-offline";
    await expect(a.engine.rotateWriteKey()).rejects.toMatchObject({ kind: "offline" });
    const first = stored(a).pendingWriteKey;
    a.net.mode = "ok";
    const second = await a.engine.rotateWriteKey();
    expect(second).not.toBe(first);
    expect(stored(a)).toMatchObject({ key: second, pendingWriteKey: null });
    await a.engine.sync();
    expect(a.engine.status().state).toBe("idle");
  });

  test("a refused rotation (4xx) drops the pending key right away", async () => {
    const a = await flakyParent();
    const kid = await joined(a.keys, "read");
    await expect(kid.engine.rotateWriteKey()).rejects.toMatchObject({ kind: "error", status: 403 });
    expect(stored(kid).pendingWriteKey).toBeNull();
    expect(kid.engine.key()).toBe(a.keys.readKey);
  });

  test("the read key: a lost response is settled the same way", async () => {
    const a = await flakyParent();
    a.net.mode = "lose-then-offline";
    await expect(a.engine.rotateReadKey()).rejects.toMatchObject({ kind: "offline" });
    const pending = stored(a).pendingReadKey;
    a.net.mode = "ok";
    await a.engine.sync();
    expect(a.engine.readKey()).toBe(pending);
    expect(stored(a).pendingReadKey).toBeNull();
    const kid = await joined({ readKey: pending }, "read");
    expect(kid.app.data["d:2026-05-01"]).toEqual({ o: "p1" });
  });

  test("a sync running during a read-key reset doesn't revert the new read key", async () => {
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
    await a.engine.createCalendar();
    a.app.data["d:2026-05-02"] = { o: "p2" };
    holdNext = true;
    const running = a.engine.sync();
    await new Promise((r) => setTimeout(r, 50));
    const fresh = await a.engine.rotateReadKey();
    release();
    await running;
    expect(a.engine.readKey()).toBe(fresh);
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

// Big calendars come in pages of 1000 items (GET /api/changes?limit=1000,
// whole revisions per page). These run against the real worker.
test.describe("big calendars (paged changes)", () => {
  function manyDays(count, owner = "p1", start = Date.UTC(2020, 0, 1)) {
    const data = {};
    for (let i = 0; i < count; i++) {
      data[`d:${new Date(start + i * 86400000).toISOString().slice(0, 10)}`] = { o: owner };
    }
    return data;
  }

  // Records the GET /api/changes calls; `failAfter(n)`: every GET after the
  // n-th from now on fails like a dropped connection until `online()`.
  function recordingFetch() {
    const gets = [];
    let allowed = Infinity;
    const fetchImpl = async (url, init) => {
      if (init.method === "GET" && url.includes("/api/changes")) {
        if (allowed <= 0) throw new TypeError("offline");
        allowed--;
        gets.push(new URL(url).search);
      }
      return fetch(url, init);
    };
    return { fetchImpl, gets, failAfter: (n) => (allowed = n), online: () => (allowed = Infinity) };
  }

  const storedRev = (d) => JSON.parse(d.storage.getItem("kk.sync")).rev;
  // The calendar's revision, from an unpaged request (as older clients make them).
  const calendarRev = async (key) =>
    (await (await fetch(`${API}/api/changes?since=0`, { headers: { Authorization: `Bearer ${key}` } })).json()).rev;

  test("a device joining a calendar of more than 1000 items gets all of them, page by page", async () => {
    const a = await parentWithCalendar(manyDays(1250));
    const net = recordingFetch();
    const b = device({ fetchImpl: net.fetchImpl });
    await b.engine.join(a.keys.writeKey, a.keys.readKey);
    expect(Object.keys(b.app.data)).toHaveLength(1250);
    expect(b.app.data).toEqual(a.app.data);
    expect(net.gets).toEqual(["?since=0&limit=1000", "?since=5&limit=1000"]);
    // One replace with the whole calendar, not one per page.
    expect(b.app.applied).toHaveLength(1);
    expect(storedRev(b)).toBe(7); // the calendar's revision, from the last page
    expect(await calendarRev(a.keys.writeKey)).toBe(7);
    // Nothing left to fetch, and the next sync starts from there.
    await b.engine.sync();
    expect(net.gets.at(-1)).toBe("?since=7&limit=1000");
    expect(b.engine.status().state).toBe("idle");
  });

  test("a join cut off half-way fails and leaves the device unchanged", async () => {
    const a = await parentWithCalendar(manyDays(1250));
    const net = recordingFetch();
    const b = device({ fetchImpl: net.fetchImpl });
    b.app.data = { "d:2030-01-01": { o: "p2" } };
    net.failAfter(1);
    await expect(b.engine.join(a.keys.readKey)).rejects.toMatchObject({ kind: "offline" });
    expect(b.engine.isEnabled()).toBe(false);
    expect(b.app.data).toEqual({ "d:2030-01-01": { o: "p2" } });
    net.online();
    await b.engine.join(a.keys.readKey);
    expect(b.app.data).toEqual(a.app.data);
  });

  test("a sync bringing more than 1000 changes, cut off half-way, resumes where it stopped", async () => {
    const a = await parentWithCalendar({ "d:2019-12-31": { o: "p2" } });
    const net = recordingFetch();
    const kid = device({ fetchImpl: net.fetchImpl });
    await kid.engine.join(a.keys.readKey);
    expect(storedRev(kid)).toBe(1);

    Object.assign(a.app.data, manyDays(1250));
    await a.engine.sync(); // revs 2..8, 200 items each but the last
    net.gets.length = 0;
    net.failAfter(1);
    await kid.engine.sync();
    expect(kid.engine.status().state).toBe("offline");
    // The first page is in and saved; the stored revision is its cursor, not the calendar's.
    expect(Object.keys(kid.app.data)).toHaveLength(1001);
    expect(storedRev(kid)).toBe(6);

    net.online();
    await kid.engine.sync();
    expect(kid.engine.status().state).toBe("idle");
    expect(net.gets).toEqual(["?since=1&limit=1000", "?since=6&limit=1000"]);
    expect(kid.app.data).toEqual(a.app.data);
    expect(storedRev(kid)).toBe(8);
    // Each item was applied once: the resumed run didn't fetch page one again.
    expect(kid.app.applied.slice(1).flat()).toHaveLength(1250);
  });

  test("an unsent local edit on an early page holds the revision back, later pages still arrive", async () => {
    const a = await parentWithCalendar({});
    let refusePosts = false;
    const fetchImpl = (url, init) =>
      refusePosts && init.method === "POST"
        ? Promise.resolve(new Response(JSON.stringify({ error: "calendar_full" }), { status: 413 }))
        : fetch(url, init);
    const b = await joined(a.keys, "write", { fetchImpl });
    const before = storedRev(b);
    Object.assign(a.app.data, manyDays(1250));
    await a.engine.sync();

    // b changes a day that is on the first page and can't send it (4xx), so it pulls anyway.
    const firstDay = "d:2020-01-01";
    const lastDay = Object.keys(a.app.data).sort().at(-1);
    b.app.data[firstDay] = { o: "p2" };
    refusePosts = true;
    await b.engine.sync();
    expect(b.engine.status().state).toBe("error");
    expect(b.app.data[firstDay]).toEqual({ o: "p2" }); // the unsent edit is kept
    expect(b.app.data[lastDay]).toEqual({ o: "p1" }); // the second page arrived
    expect(storedRev(b)).toBe(before); // judged again next time

    // Once it can push, the edit meets the other parent's version as a conflict.
    refusePosts = false;
    await b.engine.sync();
    expect(b.app.conflicts).toHaveLength(1);
    expect(b.app.conflicts[0].map((c) => c.key)).toEqual([firstDay]);
    expect(b.engine.status().state).toBe("idle");
    expect(b.app.data).toEqual(a.app.data);
    expect(storedRev(b)).toBe(await calendarRev(a.keys.writeKey));
  });
});
