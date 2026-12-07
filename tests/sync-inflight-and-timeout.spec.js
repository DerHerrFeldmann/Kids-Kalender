// A sync that is still in flight when the device leaves or joins another
// calendar must not write its stale config back, and a request that never
// answers must end as "offline" instead of hanging.
const { test, expect } = require("@playwright/test");
const { createSyncEngine } = require("../sync.js");

const { API_BASE: API } = require("./support/env");

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

function engineWith(options) {
  const storage = memoryStorage();
  const data = {};
  const engine = createSyncEngine({
    apiBase: API,
    storage,
    adapter: {
      snapshot: () => ({ ...data }),
      apply: () => true,
      resolveConflicts: async () => "theirs",
      onChange() {},
    },
    ...options,
  });
  return { engine, storage };
}

const storedKey = (storage) => JSON.parse(storage.getItem("kk.sync") ?? "{}").key ?? null;

// Holds back GET /api/changes answers for one key until released.
function gatedFetch(gatedKey) {
  let release;
  let armed = false;
  const gate = new Promise((r) => (release = r));
  const fetchImpl = async (url, init) => {
    const res = await fetch(url, init);
    if (armed && init.method === "GET" && init.headers.Authorization === `Bearer ${gatedKey}`) await gate;
    return res;
  };
  return { fetchImpl, release, arm: () => (armed = true) };
}

test("leaving during an in-flight sync is not undone by it", async () => {
  const setup = engineWith({});
  const { writeKey } = await setup.engine.createCalendar();
  const g = gatedFetch(writeKey);
  const d = engineWith({ fetchImpl: g.fetchImpl });
  await d.engine.join(writeKey);
  g.arm();
  const inFlight = d.engine.sync();
  await new Promise((r) => setTimeout(r, 100));
  d.engine.leave();
  g.release();
  await inFlight;
  expect(d.engine.isEnabled()).toBe(false);
});

test("joining another calendar during an in-flight sync is not overwritten by it", async () => {
  const a = await engineWith({}).engine.createCalendar();
  const b = await engineWith({}).engine.createCalendar();
  const g = gatedFetch(a.writeKey);
  const d = engineWith({ fetchImpl: g.fetchImpl });
  await d.engine.join(a.writeKey);
  g.arm();
  const inFlight = d.engine.sync();
  await new Promise((r) => setTimeout(r, 100));
  await d.engine.join(b.writeKey);
  g.release();
  await inFlight;
  expect(storedKey(d.storage)).toBe(b.writeKey);
});

test("a request that never answers fails as offline after the timeout", async () => {
  const hanging = (url, { signal }) =>
    new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
  const d = engineWith({ fetchImpl: hanging, requestTimeoutMs: 100 });
  await expect(d.engine.join("A".repeat(43))).rejects.toMatchObject({ kind: "offline" });
});
