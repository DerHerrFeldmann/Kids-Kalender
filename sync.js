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
// Items per GET /api/changes page (the server's MAX_CHANGES_PAGE). Pages end
// on whole revisions and come in revision order; `hasMore`/`cursor` say
// whether and where to continue. A server without paging ignores `limit`
// and answers everything at once, without `hasMore`.
const PAGE_SIZE = 1000;
const changesPath = (since) => `/api/changes?since=${since}&limit=${PAGE_SIZE}`;
// Another page follows (and the server made progress, so this can't loop).
const hasNextPage = (res, since) => res.hasMore === true && Number.isSafeInteger(res.cursor) && res.cursor > since;
const SCHEDULE_DELAY_MS = 800;
const POLL_INTERVAL_MS = 30000;
const REQUEST_TIMEOUT_MS = 15000;

class SyncError extends Error {
  // `detail`: the server's error body ({ error, index? }) when it sent one.
  constructor(kind, status, detail = null) {
    super(kind);
    this.kind = kind;
    this.status = status;
    this.detail = detail;
  }
}

// JSON with sorted keys: key order must not matter when deciding whether two
// values are equal. Otherwise as on the wire: an array stays an array (not
// {"0":...}), undefined members are left out, undefined in an array is null.
function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v ?? null)).join(",")}]`;
  return `{${Object.keys(value)
    .filter((k) => value[k] !== undefined)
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
  // `pendingWriteKey`/`pendingReadKey`: a key this device asked the server to
  // switch to, saved before the request went out. Until the answer is known
  // (see resolvePending) it may or may not be the one the server expects.
  return {
    key: null,
    role: null,
    readKey: null,
    pendingWriteKey: null,
    pendingReadKey: null,
    rev: 0,
    revs: {},
    base: {},
    lastSyncAt: null,
    rejected: false,
    // key -> stableStringify(value) of a change the server refused as
    // invalid (see pushChunk); not sent again unless the value changes.
    refused: {},
    // key -> [stableStringify(value), ...] of changes sent whose answer
    // never arrived (offline mid-request, app closed): the server may hold
    // any of them, or still the base. Until that is settled the key counts
    // as unsent, so the next push asks the server (see pushChunk/push).
    // At most one entry per distinct value sent while unanswered.
    inflight: {},
  };
}

// Same format as the server's keys: 32 random bytes as 43 base64url characters.
function generateKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const KEY_RE = /^[A-Za-z0-9_-]{43}$/;
const isWellFormedKey = (k) => typeof k === "string" && KEY_RE.test(k);

const PENDING_FIELD = { write: "pendingWriteKey", read: "pendingReadKey" };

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
  // The key fields are only ever changed by rotate()/resolvePending(), which
  // save directly: a sync that started earlier must not revert them.
  function saveIfCurrent(cfg) {
    const current = load();
    if (current.key !== cfg.key) return;
    save({
      ...cfg,
      readKey: current.readKey,
      pendingWriteKey: current.pendingWriteKey,
      pendingReadKey: current.pendingReadKey,
    });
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
    if (!res.ok) throw new SyncError("error", res.status, await res.json().catch(() => null));
    try {
      return await res.json();
    } catch {
      // A 200 that isn't JSON (captive portal, proxy page) is not our server.
      throw new SyncError("error", res.status);
    }
  }

  // A local value the server refused as invalid (see pushChunk).
  function isRefused(cfg, snapshot, key) {
    return cfg.refused[key] !== undefined && cfg.refused[key] === stableStringify(snapshot[key] ?? null);
  }

  // Not (known to be) on the server: changed since the last sync, or sent
  // without an answer -- even if changed back since (a day cleared again,
  // an undo), as the server may hold what was sent.
  function isUnsent(cfg, snapshot, key) {
    return key in cfg.inflight || !sameValue(snapshot[key], cfg.base[key]);
  }

  function localChanges(cfg, snapshot) {
    const keys = new Set([...Object.keys(snapshot), ...Object.keys(cfg.base), ...Object.keys(cfg.inflight)]);
    const changes = [];
    for (const key of keys) {
      const value = snapshot[key] ?? null;
      if (isRefused(cfg, snapshot, key)) continue;
      if (isUnsent(cfg, snapshot, key)) {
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
    delete cfg.refused[change.key];
    delete cfg.inflight[change.key];
  }

  // Returns whether anything was added. Replaces the lists rather than
  // pushing into them: pushChunk restores from a shallow copy.
  function markInflight(cfg, chunk) {
    let added = false;
    for (const { key, value } of chunk) {
      const sent = stableStringify(value);
      const known = cfg.inflight[key] ?? [];
      if (!known.includes(sent)) {
        cfg.inflight[key] = [...known, sent];
        added = true;
      }
    }
    return added;
  }

  // A conflict with a write of this device whose answer was lost: the
  // server applied it after all. Not a conflict to ask the user about.
  // (Another device writing the very same value meanwhile looks the same;
  // both parents wanted that value, so nothing is lost by not asking.)
  function isOwnLostWrite(cfg, conflict) {
    return Boolean(cfg.inflight[conflict.key]?.includes(stableStringify(conflict.value)));
  }

  // The server refuses a whole chunk (400 invalid_change, naming the change
  // by its index) for one change it considers invalid. Sent again on every
  // run, that would fail every sync, and as the push comes before the pull,
  // nothing would arrive any more either. So that change stays on this device
  // only (cfg.refused) and the rest of the chunk is sent again without it.
  async function pushChunk(cfg, chunk, force) {
    let res;
    const inflightBefore = { ...cfg.inflight };
    for (;;) {
      // Saved before the request: if its answer is lost, the next run knows.
      if (markInflight(cfg, chunk)) saveIfCurrent(cfg);
      try {
        res = await request("POST", "/api/changes", cfg.key, { changes: chunk, ...(force ? { force: true } : {}) });
        break;
      } catch (err) {
        // An answer arrived (an error status): the server applied nothing.
        if (!(err instanceof SyncError && err.kind === "offline")) cfg.inflight = { ...inflightBefore };
        const index = err instanceof SyncError && err.detail?.error === "invalid_change" ? err.detail.index : undefined;
        if (!Number.isInteger(index) || !chunk[index]) {
          saveIfCurrent(cfg);
          throw err;
        }
        // No key or value in the log: both are the family's data.
        console.warn("sync: the server refused a change; it stays on this device only");
        cfg.refused[chunk[index].key] = stableStringify(chunk[index].value);
        chunk = chunk.filter((_, i) => i !== index);
        if (chunk.length === 0) {
          saveIfCurrent(cfg);
          return [];
        }
      }
    }
    const applied = new Set(res.applied);
    for (const change of chunk) if (applied.has(change.key)) recordApplied(cfg, change, res.rev);
    // What this request sent for a conflicting key is known not to be applied.
    for (const { key } of res.conflicts) {
      if (inflightBefore[key]) cfg.inflight[key] = inflightBefore[key];
      else delete cfg.inflight[key];
    }
    saveIfCurrent(cfg);
    return res.conflicts;
  }

  async function pushAll(cfg, changes, force) {
    const conflicts = [];
    for (let i = 0; i < changes.length; i += CHUNK_SIZE) {
      conflicts.push(...(await pushChunk(cfg, changes.slice(i, i + CHUNK_SIZE), force)));
    }
    return conflicts;
  }

  async function push(cfg) {
    const changes = localChanges(cfg, adapter.snapshot());
    const mine = new Map(changes.map((c) => [c.key, c.value]));
    // This device's own earlier write is in the way: send the current value
    // on top of it, without asking. Anything else is a real conflict.
    const conflicts = [];
    const own = [];
    for (const c of await pushAll(cfg, changes, false)) {
      if (isOwnLostWrite(cfg, c)) own.push({ key: c.key, value: mine.get(c.key) ?? null, baseRev: c.rev });
      else conflicts.push(c);
    }
    conflicts.push(...(await pushAll(cfg, own, false)));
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
      await pushAll(cfg, retry, true);
    }
  }

  // Page by page: each one is applied and saved on its own, so a pull cut off
  // half-way (offline, app closed) resumes after the last page it finished.
  // Until the last page, the server's `rev` is that page's cursor; only the
  // last page brings the calendar's revision.
  async function pull(cfg) {
    let since = cfg.rev;
    // Only advance past revisions we've fully processed: with an unsent
    // edit pending, the same items are fetched again next time and judged
    // again then. Later pages are still applied meanwhile.
    let allSettled = true;
    for (;;) {
      const res = await request("GET", changesPath(since), cfg.key);
      const settled = applyPage(cfg, res);
      if (settled === null) return false;
      allSettled &&= settled;
      if (allSettled) cfg.rev = res.rev;
      if (!hasNextPage(res, since)) break;
      saveIfCurrent(cfg);
      since = res.cursor;
    }
    cfg.lastSyncAt = new Date().toISOString();
    cfg.rejected = false;
    saveIfCurrent(cfg);
    return true;
  }

  // Applies one page of remote items. Returns whether every item of it was
  // taken, or null when the app is busy (nothing taken, try later).
  function applyPage(cfg, res) {
    cfg.role = res.role;
    const snapshot = adapter.snapshot();
    // An unsent local edit (see isUnsent: a failed, unresolved or unanswered
    // push) must stay untouched here, revision included: its stale baseRev
    // is exactly what lets the next push notice that somebody else changed
    // the same day in the meantime.
    // A local value the server refused can never be sent: the server's
    // version replaces it rather than staying held back behind it.
    const refused = (item) => isRefused(cfg, snapshot, item.key);
    const settled = res.items.filter((item) => refused(item) || !isUnsent(cfg, snapshot, item.key));
    const fresh = settled.filter((item) => refused(item) || !sameValue(item.value, cfg.base[item.key]));
    if (fresh.length && adapter.apply(fresh, { replace: false }) === false) return null;
    for (const item of settled) recordApplied(cfg, item, item.rev);
    return settled.length === res.items.length;
  }

  async function syncOnce() {
    if (!load().key) return;
    setStatus("syncing");
    // A key rotation whose answer never arrived is settled first: if it went
    // through, the current key is already refused and the pending one is ours.
    await resolvePending();
    const cfg = load();
    if (!cfg.key) {
      setStatus("idle");
      return;
    }
    try {
      // A push the server turned down (4xx other than 401: calendar full,
      // body too large ...) must not keep the other parent's changes out:
      // pull anyway, then report it. The edits stay unsent for the next run.
      let pushFailure = null;
      if (cfg.role !== "read") {
        try {
          await push(cfg);
        } catch (err) {
          const pushRejected = err instanceof SyncError && err.kind === "error" && err.status >= 400 && err.status < 500;
          if (!pushRejected) throw err;
          pushFailure = err;
        }
      }
      await pull(cfg);
      if (pushFailure) throw pushFailure;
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
    // All pages first: the device's data is replaced only once the whole
    // calendar has arrived, so a join cut off half-way changes nothing.
    const items = [];
    let since = 0;
    let res;
    for (;;) {
      res = await request("GET", changesPath(since), key);
      items.push(...res.items);
      if (!hasNextPage(res, since)) break;
      since = res.cursor;
    }
    const cfg = { ...emptyConfig(), key, role: res.role, readKey: res.role === "write" ? readKey : null };
    adapter.apply(items, { replace: true });
    for (const item of items) recordApplied(cfg, item, item.rev);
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

  // Set while a rotation request is out: its pending key is undecided by
  // design then, so resolvePending() must not judge (and drop) it meanwhile.
  let rotating = false;

  function adoptKey(cfg, which, key) {
    if (which === "read") cfg.readKey = key;
    else {
      cfg.key = key;
      cfg.rejected = false;
    }
  }

  /**
   * Settles keys from rotations whose response was lost (app killed, network
   * gone): tries each pending key. Accepted in the expected role -> the
   * rotation happened, it becomes the key in use. Refused -> it never
   * happened, the pending key is dropped. Offline/server error -> undecided,
   * kept for the next attempt. Returns which kinds of key it adopted.
   */
  async function resolvePending({ notify = true } = {}) {
    const adopted = [];
    if (rotating) return adopted;
    for (const which of ["write", "read"]) {
      const field = PENDING_FIELD[which];
      const before = load();
      const pending = before[field];
      if (!before.key || !pending) continue;
      let role = null;
      try {
        // Only the role matters here: one item is the smallest answer.
        role = (await request("GET", `/api/changes?since=${before.rev}&limit=1`, pending)).role;
      } catch (err) {
        if (!(err instanceof SyncError && err.kind === "unauthorized")) continue;
      }
      // Left, joined elsewhere or rotated again meanwhile: not ours to settle.
      const cfg = load();
      if (cfg.key !== before.key || cfg[field] !== pending) continue;
      cfg[field] = null;
      if (role === which) {
        adoptKey(cfg, which, pending);
        adopted.push(which);
      }
      save(cfg);
    }
    if (adopted.length) {
      if (status.state === "unauthorized") Object.assign(status, { state: "idle", error: null });
      adapter.onChange();
      if (notify) for (const which of adopted) adapter.onKeyRecovered?.(which);
    }
    return adopted;
  }

  // The new key is made here and saved as pending before the request goes
  // out, so a lost response can't lock this device out (see resolvePending).
  async function rotate(which) {
    const field = PENDING_FIELD[which];
    // An older rotation still undecided must be settled first: starting a new
    // one would overwrite the key that may already be the valid one.
    await resolvePending();
    const start = load();
    if (start[field]) throw new SyncError("offline");
    const oldKey = start.key;
    const newKey = generateKey();
    save({ ...start, [field]: newKey });

    let failure = null;
    rotating = true;
    try {
      const res = await request("POST", "/api/keys/rotate", oldKey, { which, newKey });
      if ((which === "read" ? res.readKey : res.writeKey) !== newKey) failure = new SyncError("error");
    } catch (err) {
      failure = err;
    } finally {
      rotating = false;
    }

    const cfg = load();
    if (cfg.key !== oldKey || cfg[field] !== newKey) {
      // Left or joined another calendar meanwhile.
      throw failure ?? new SyncError("error");
    }
    if (failure) {
      // A clear "no" from the server (4xx): nothing changed there.
      if (failure instanceof SyncError && failure.status >= 400 && failure.status < 500) {
        save({ ...cfg, [field]: null });
        throw failure;
      }
      // No (usable) answer: maybe the server did switch. Find out right away; if that
      // fails too, the pending key stays for the next sync to settle.
      const adopted = await resolvePending({ notify: false });
      if (!adopted.includes(which)) throw failure;
    } else {
      adoptKey(cfg, which, newKey);
      cfg[field] = null;
      save(cfg);
      // A sync refused with the old key while this was in flight.
      if (status.state === "unauthorized") {
        Object.assign(status, { state: "idle", error: null });
        schedule();
      }
      adapter.onChange();
    }
    return newKey;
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
    hasPendingKey: () => {
      const c = load();
      return Boolean(c.pendingWriteKey || c.pendingReadKey);
    },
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
  if (!isWellFormedKey(key) || (readKey !== null && !isWellFormedKey(readKey))) return null;
  return { key, readKey };
}

// What a person pastes into "Mit Einladungslink verbinden" (an installed
// Home Screen app can't be opened by the link: it has its own storage): the
// whole link, its fragment (`#k=…&r=…` or `k=…&r=…`) or a bare key (the
// server then tells the role). Tolerated: whitespace and line breaks
// anywhere (a key never contains any), surrounding quotes or brackets, a
// trailing sentence mark and percent-encoding. Anything else is null.
const INVISIBLE_RE = /[\s​-‍⁠﻿]+/g;
const WRAPPING_RE = /^["'`<>«»‹›“”„‟‘’‚‛()[\]]+|["'`<>«»‹›“”„‟‘’‚‛()[\].,;:!?]+$/g;
// A link is ~150 characters; a pasted message of a few lines still fits.
const MAX_INPUT_LENGTH = 2000;

function parseLinkInput(text) {
  if (typeof text !== "string" || text.length > MAX_INPUT_LENGTH) return null;
  let s = text.replace(INVISIBLE_RE, "");
  if (/%[0-9A-Fa-f]{2}/.test(s)) {
    try {
      s = decodeURIComponent(s).replace(INVISIBLE_RE, "");
    } catch {
      return null;
    }
    // Encoded twice: no key contains '%', so this is no link of ours.
    if (s.includes("%")) return null;
  }
  s = s.replace(WRAPPING_RE, "");
  if (isWellFormedKey(s)) return { key: s, readKey: null };
  const at = s.indexOf("#k=");
  if (at >= 0) return parseLinkHash(s.slice(at));
  return s.startsWith("k=") ? parseLinkHash(`#${s}`) : null;
}

return { createSyncEngine, buildLink, parseLinkHash, parseLinkInput, stableStringify, sameValue, DEFAULT_API_BASE };
})();

if (typeof module !== "undefined") module.exports = KKSync;
