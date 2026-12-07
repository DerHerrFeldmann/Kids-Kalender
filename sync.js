// Client side of the online calendar (see server/): keeps this device's
// calendar in sync with the shared one, without any accounts -- access is a
// long random key in the link (write key: edit, read key: view only).
//
// The engine never hooks into individual edits. Instead it compares what the
// app holds right now (adapter.snapshot()) with the state as of the last
// successful sync (`base`) and sends the difference. That way every source of
// change (tapping, painting, notes, undo, restore, importing a shared month)
// is covered without app.js having to report each one.
//
// Plain script (no modules) like app.js, wrapped in a namespace so its helper
// names can't collide with app.js's globals; also loadable with require() so
// the engine can be tested in Node against the real server.
const KKSync = (() => {

const DEFAULT_API_BASE = "https://apartogether-api.markofeldmann-development.workers.dev";
const STORAGE_KEY = "kk.sync";
const CHUNK_SIZE = 200;
const SCHEDULE_DELAY_MS = 800;
const POLL_INTERVAL_MS = 30000;
const REQUEST_TIMEOUT_MS = 15000;

class SyncError extends Error {
  constructor(kind, status) {
    super(kind);
    this.kind = kind;
    this.status = status;
  }
}

// Key order must not matter when deciding whether two values are equal.
function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  return `{${Object.keys(value)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`)
    .join(",")}}`;
}

function sameValue(a, b) {
  return stableStringify(a ?? null) === stableStringify(b ?? null);
}

function emptyConfig() {
  // `rejected`: the server refused the key (link reset, calendar deleted);
  // kept so the app can word a re-join accurately even after a restart.
  return { key: null, role: null, readKey: null, rev: 0, revs: {}, base: {}, lastSyncAt: null, rejected: false };
}

/**
 * @param {object} options
 * @param {string} options.apiBase
 * @param {Storage} options.storage                localStorage-like
 * @param {typeof fetch} [options.fetchImpl]
 * @param {number} [options.requestTimeoutMs]     a request slower than this counts as offline
 * @param {object} options.adapter
 *   snapshot(): { [itemKey]: value }                 the app's current data as sync items
 *   apply(items, { replace }): boolean               write remote items into the app; false = "busy, try later"
 *   resolveConflicts(conflicts): Promise<"mine"|"theirs">   conflicts: [{ key, mine, theirs }]
 *   onChange(): void                                 role or status changed
 */
function createSyncEngine({ apiBase, storage, fetchImpl, adapter, requestTimeoutMs = REQUEST_TIMEOUT_MS }) {
  const doFetch = fetchImpl ?? ((...args) => fetch(...args));
  const status = { state: "idle", error: null };
  let scheduleTimer = null;
  let running = null;
  let runAgain = false;

  function load() {
    try {
      const parsed = JSON.parse(storage.getItem(STORAGE_KEY));
      return parsed && typeof parsed === "object" ? { ...emptyConfig(), ...parsed } : emptyConfig();
    } catch {
      return emptyConfig();
    }
  }

  function save(cfg) {
    storage.setItem(STORAGE_KEY, JSON.stringify(cfg));
  }

  // Sync paths hold a config loaded before their awaits. If the device has
  // left or joined another calendar since, writing it back would undo that.
  function saveIfCurrent(cfg) {
    if (load().key === cfg.key) save(cfg);
  }

  function setStatus(state, error = null) {
    status.state = state;
    status.error = error;
    adapter.onChange();
  }

  async function request(method, path, key, body) {
    let res;
    // A hung connection must end as "offline", not leave the status on "syncing".
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
    try {
      res = await doFetch(`${apiBase}${path}`, {
        method,
        headers: {
          ...(key ? { Authorization: `Bearer ${key}` } : {}),
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } catch {
      throw new SyncError("offline");
    } finally {
      clearTimeout(timer);
    }
    if (res.status === 401) throw new SyncError("unauthorized", 401);
    if (!res.ok) throw new SyncError("error", res.status);
    try {
      return await res.json();
    } catch {
      // A 200 that isn't JSON (captive portal, proxy page) is not our server.
      throw new SyncError("error", res.status);
    }
  }

  function localChanges(cfg, snapshot) {
    const keys = new Set([...Object.keys(snapshot), ...Object.keys(cfg.base)]);
    const changes = [];
    for (const key of keys) {
      const value = snapshot[key] ?? null;
      if (!sameValue(value, cfg.base[key])) {
        changes.push({ key, value, baseRev: cfg.revs[key] ?? 0 });
      }
    }
    return changes.sort((a, b) => (a.key < b.key ? -1 : 1));
  }

  function recordApplied(cfg, change, rev) {
    if (change.value === null) delete cfg.base[change.key];
    else cfg.base[change.key] = change.value;
    // Tombstone revisions are kept: re-creating a deleted day must be based
    // on the deletion's revision, or the server sees it as a conflict.
    cfg.revs[change.key] = rev;
  }

  async function pushChunk(cfg, chunk, force) {
    const res = await request("POST", "/api/changes", cfg.key, { changes: chunk, ...(force ? { force: true } : {}) });
    const applied = new Set(res.applied);
    for (const change of chunk) if (applied.has(change.key)) recordApplied(cfg, change, res.rev);
    saveIfCurrent(cfg);
    return res.conflicts;
  }

  async function push(cfg) {
    const changes = localChanges(cfg, adapter.snapshot());
    const mine = new Map(changes.map((c) => [c.key, c.value]));
    const conflicts = [];
    for (let i = 0; i < changes.length; i += CHUNK_SIZE) {
      conflicts.push(...(await pushChunk(cfg, changes.slice(i, i + CHUNK_SIZE), false)));
    }
    if (conflicts.length === 0) return;

    const choice = await adapter.resolveConflicts(
      conflicts.map((c) => ({ key: c.key, mine: mine.get(c.key) ?? null, theirs: c.value }))
    );
    if (choice === "theirs") {
      // The server's version wins: take it, and treat it as already synced.
      const accepted = conflicts.map((c) => ({ key: c.key, value: c.value }));
      adapter.apply(accepted, { replace: false, force: true });
      for (const c of conflicts) recordApplied(cfg, { key: c.key, value: c.value }, c.rev);
      saveIfCurrent(cfg);
    } else {
      // Keep mine: re-send on top of the revision we just learned about.
      const retry = conflicts.map((c) => ({ key: c.key, value: mine.get(c.key) ?? null, baseRev: c.rev }));
      for (let i = 0; i < retry.length; i += CHUNK_SIZE) {
        await pushChunk(cfg, retry.slice(i, i + CHUNK_SIZE), true);
      }
    }
  }

  async function pull(cfg) {
    const res = await request("GET", `/api/changes?since=${cfg.rev}`, cfg.key);
    cfg.role = res.role;
    const snapshot = adapter.snapshot();
    // A key whose local value differs from `base` is an unsent local edit
    // (a failed or unresolved push). It must stay untouched here, revision
    // included: its stale baseRev is exactly what lets the next push notice
    // that somebody else changed the same day in the meantime.
    const settled = res.items.filter((item) => sameValue(snapshot[item.key], cfg.base[item.key]));
    const fresh = settled.filter((item) => !sameValue(item.value, cfg.base[item.key]));
    if (fresh.length && adapter.apply(fresh, { replace: false }) === false) return false;
    for (const item of settled) recordApplied(cfg, item, item.rev);
    // Only advance past revisions we've fully processed: with an unsent
    // edit pending, the same items are fetched again next time and judged
    // again then.
    if (settled.length === res.items.length) cfg.rev = res.rev;
    cfg.lastSyncAt = new Date().toISOString();
    cfg.rejected = false;
    saveIfCurrent(cfg);
    return true;
  }

  async function syncOnce() {
    const cfg = load();
    if (!cfg.key) return;
    setStatus("syncing");
    try {
      if (cfg.role !== "read") await push(cfg);
      await pull(cfg);
      setStatus("idle");
    } catch (err) {
      // The key changed while this run was waiting (link reset on this
      // device, left, calendar deleted): its failure is about a key that is
      // no longer ours. Run again with the current one, if any.
      if (load().key !== cfg.key) {
        if (load().key) runAgain = true;
        setStatus("idle");
        return;
      }
      if (err instanceof SyncError && err.kind === "unauthorized") {
        cfg.rejected = true;
        saveIfCurrent(cfg);
      }
      // Anything unexpected must not leave the status stuck on "syncing".
      if (err instanceof SyncError) setStatus(err.kind, err.status ?? null);
      else {
        console.error("sync failed unexpectedly", err);
        setStatus("error");
      }
    }
  }

  // One run at a time; a request that arrives mid-run triggers exactly one
  // more run afterwards, so no edit is left behind but runs never pile up.
  function sync() {
    if (running) {
      runAgain = true;
      return running;
    }
    running = (async () => {
      try {
        do {
          runAgain = false;
          await syncOnce();
        } while (runAgain);
      } finally {
        running = null;
      }
    })();
    return running;
  }

  function schedule() {
    if (!load().key) return;
    clearTimeout(scheduleTimer);
    scheduleTimer = setTimeout(sync, SCHEDULE_DELAY_MS);
  }

  async function createCalendar() {
    const { writeKey, readKey } = await request("POST", "/api/calendars", null, undefined);
    save({ ...emptyConfig(), key: writeKey, role: "write", readKey });
    await sync();
    return { writeKey, readKey };
  }

  /** Switches this device to another calendar; the local data is replaced by the shared one. */
  async function join(key, readKey = null) {
    const res = await request("GET", "/api/changes?since=0", key);
    const cfg = { ...emptyConfig(), key, role: res.role, readKey: res.role === "write" ? readKey : null };
    adapter.apply(res.items, { replace: true });
    for (const item of res.items) recordApplied(cfg, item, item.rev);
    cfg.rev = res.rev;
    cfg.lastSyncAt = new Date().toISOString();
    save(cfg);
    setStatus("idle");
  }

  function leave() {
    clearTimeout(scheduleTimer);
    storage.removeItem(STORAGE_KEY);
    setStatus("idle");
  }

  async function rotate(which) {
    const oldKey = load().key;
    const res = await request("POST", "/api/keys/rotate", oldKey, { which });
    // Reloaded after the request: a sync may have saved progress meanwhile.
    const cfg = load();
    if (cfg.key !== oldKey) throw new SyncError("error");
    if (which === "read") cfg.readKey = res.readKey;
    else cfg.key = res.writeKey;
    save(cfg);
    adapter.onChange();
    return which === "read" ? res.readKey : res.writeKey;
  }

  /** Deletes the online calendar for everyone, then leaves it; local data stays. Throws (and changes nothing) on failure. */
  async function deleteCalendar() {
    const key = load().key;
    await request("POST", "/api/calendar/delete", key, undefined);
    if (load().key === key) leave();
  }

  /** Authenticated call for related endpoints (push subscription, handovers). */
  function api(method, path, body) {
    const cfg = load();
    if (!cfg.key) return Promise.reject(new SyncError("not_enabled"));
    return request(method, path, cfg.key, body);
  }

  function start() {
    const trigger = () => {
      // Once the key was rejected, polling can't succeed until the user
      // opens a fresh link (which resets the status); don't hammer the server.
      if (document.visibilityState === "visible" && status.state !== "unauthorized") sync();
    };
    document.addEventListener("visibilitychange", trigger);
    window.addEventListener("online", trigger);
    window.addEventListener("focus", trigger);
    setInterval(trigger, POLL_INTERVAL_MS);
    trigger();
  }

  return {
    sync,
    schedule,
    start,
    createCalendar,
    join,
    leave,
    api,
    rotateReadKey: () => rotate("read"),
    rotateWriteKey: () => rotate("write"),
    deleteCalendar,
    wasRejected: () => Boolean(load().rejected),
    isEnabled: () => Boolean(load().key),
    role: () => load().role,
    isReadOnly: () => {
      const c = load();
      return Boolean(c.key) && c.role === "read";
    },
    readKey: () => load().readKey,
    key: () => load().key,
    lastSyncAt: () => load().lastSyncAt,
    status: () => ({ ...status }),
  };
}

// Where the shareable links point to: the current page, with the key in the
// URL *fragment*, which browsers never send to any server (not to GitHub
// Pages, not in a Referer header).
function buildLink(pageUrl, { key, readKey }) {
  const params = new URLSearchParams({ k: key });
  if (readKey) params.set("r", readKey);
  return `${pageUrl}#${params.toString()}`;
}

function parseLinkHash(hash) {
  if (!hash.startsWith("#k=")) return null;
  const params = new URLSearchParams(hash.slice(1));
  const key = params.get("k");
  const readKey = params.get("r");
  const wellFormed = (k) => typeof k === "string" && /^[A-Za-z0-9_-]{43}$/.test(k);
  if (!wellFormed(key) || (readKey !== null && !wellFormed(readKey))) return null;
  return { key, readKey };
}

return { createSyncEngine, buildLink, parseLinkHash, stableStringify, DEFAULT_API_BASE };
})();

if (typeof module !== "undefined") module.exports = KKSync;
