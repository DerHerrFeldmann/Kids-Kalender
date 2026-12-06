// A 200 that isn't JSON (captive portal, proxy page) must end as a sync error,
// not leave the status stuck on "syncing" with an unhandled rejection.
const { test, expect } = require("@playwright/test");
const { createSyncEngine } = require("../sync.js");

test("a non-JSON 200 response sets status error", async () => {
  const store = new Map([["kk.sync", JSON.stringify({ key: "k" })]]);
  const storage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  const engine = createSyncEngine({
    apiBase: "http://x",
    storage,
    fetchImpl: async () => new Response("<html>portal</html>", { status: 200 }),
    adapter: { snapshot: () => ({}), apply: () => true, resolveConflicts: async () => "theirs", onChange() {} },
  });
  await engine.sync();
  expect(engine.status().state).toBe("error");
});
