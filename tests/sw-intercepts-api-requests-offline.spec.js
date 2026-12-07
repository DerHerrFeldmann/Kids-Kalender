// The service worker is for the app shell only: answering API calls from the
// cache would make an offline device look freshly synced.
const { test, expect } = require("@playwright/test");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { BASE_URL, API_BASE } = require("./support/env");

function loadFetchHandler() {
  const handlers = {};
  const self = {
    location: { origin: BASE_URL },
    addEventListener: (type, fn) => (handlers[type] = fn),
    skipWaiting() {},
    clients: { claim() {} },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../sw.js"), "utf8"), { self, URL, navigator: {}, caches: { match: async () => undefined }, fetch: () => Promise.reject(new Error("offline")) });
  return handlers.fetch;
}

function intercepts(url, method = "GET") {
  let responded = false;
  loadFetchHandler()({ request: { url, method }, respondWith: (p) => { responded = true; p.catch(() => {}); }, waitUntil() {} });
  return responded;
}

test("still handles same-origin GET requests", () => {
  expect(intercepts(`${BASE_URL}/app.js`)).toBe(true);
});

test("ignores cross-origin API GETs", () => {
  expect(intercepts(`${API_BASE}/api/changes?since=0`)).toBe(false);
});

test("ignores non-GET requests", () => {
  expect(intercepts(`${BASE_URL}/app.js`, "POST")).toBe(false);
});
