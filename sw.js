const CACHE_NAME = "kk-cache-v28";
const ASSETS = [
  "./",
  "./index.html",
  "./styles.css",
  "./i18n.js",
  "./locales/en.js",
  "./locales/de.js",
  "./locales/es.js",
  "./locales/fr.js",
  "./locales/it.js",
  "./locales/pt.js",
  "./locales/ru.js",
  "./locales/tr.js",
  "./locales/id.js",
  "./locales/ko.js",
  "./locales/ja.js",
  "./locales/zh-Hans.js",
  "./locales/hi.js",
  "./locales/ar.js",
  "./sync.js",
  "./app-model.js",
  "./app-storage.js",
  "./app-editing.js",
  "./app-grid.js",
  "./app-dialogs.js",
  "./app-notes.js",
  "./app-share.js",
  "./app-sync.js",
  "./app-push.js",
  "./app-settings.js",
  "./app-connect.js",
  "./app-gestures.js",
  "./app-init.js",
  "./manifest.json",
  "./icons/icon-180.png",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/icon-maskable-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS)));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))))
  );
  self.clients.claim();
});

// Network-first: this app gets iterated on often, so a deploy should show up
// the moment the phone is next online, not on some later reload. The cache
// only kicks in as a fallback when there's no connection at all.
self.addEventListener("fetch", (event) => {
  // Only the app shell: API calls (cross-origin, POST) must reach the network
  // or fail, never be answered from the cache -- offline would look "synced".
  if (event.request.method !== "GET" || new URL(event.request.url).origin !== self.location.origin) return;
  event.respondWith(
    // A plain fetch() still honors the browser's ordinary HTTP cache, so a
    // deploy landing within an asset's Cache-Control max-age window could
    // silently keep serving the previous version despite this being
    // "network-first" — no-store forces an actual round-trip every time.
    fetch(event.request, { cache: "no-store" })
      .then((response) => {
        if (response.ok) {
          // Keep the worker alive until the cache write lands — respondWith's
          // promise already resolved with `response` by the time this runs,
          // so without waitUntil the browser is free to kill the worker
          // mid-write, silently leaving the offline fallback on a stale asset.
          event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.put(event.request, response.clone())));
        }
        return response;
      })
      .catch(() => caches.match(event.request))
  );
});

self.addEventListener("push", (event) => {
  const data = event.data ? event.data.json() : {};
  event.waitUntil(
    Promise.all([
      self.registration.showNotification(data.title || "Apartogether", { body: data.body || "" }),
      updateBadge(data.badge),
    ])
  );
});

function updateBadge(badge) {
  if (badge === undefined || !("setAppBadge" in navigator)) return Promise.resolve();
  return badge > 0 ? navigator.setAppBadge(badge) : navigator.clearAppBadge();
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: "window" }).then((clients) => {
      const existing = clients.find((client) => client.url.includes(self.registration.scope));
      if (existing) return existing.focus();
      return self.clients.openWindow("./");
    })
  );
});
