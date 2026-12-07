// Model-based property test (fast-check commands) of the sync engine
// (sync.js createSyncEngine) against the REAL worker: server/src/index.js,
// calendars.js and validate.js run unchanged in process, on SQLite
// (tests/support/fake-d1.js, D1 API mapping documented there). Node only,
// no browser, no :8787.
//
// Devices: A (created the calendar, write), B (joined with the write link,
// write), C (joined with the read link, read only). Each has its own storage,
// its own app data (the adapter) and its own network.
//
// Commands (random sequences, shrunk on failure):
//   edit        A or B sets a day/settings to a new value, an invalid value
//               (the server refuses it: cfg.refused quarantine) or deletes it
//   revert      A or B puts a key back to the value it last synced (undo)
//   sync        one device syncs
//   sync2       two devices sync concurrently (their requests interleave)
//   offline     a sync where every request fails
//   drop        a sync where request #n reaches the server, which applies
//               it, but the response is lost
//   restart     the engine is rebuilt from storage (app reload)
//   rotate      A or B resets the read or write link (optionally losing the
//               response); the devices holding the old key re-join with the
//               new link, as the app's users would
// Every run also pages GET /api/changes with a random small `limit`.
//
// Properties, checked after every command (I) and after quiescence (Q:
// everybody online, sync rounds until nothing changes):
//   I  rev monotonic: each device's stored revision never decreases and
//      never exceeds the server's; the server's never decreases
//   Q  quiescence is reached within a few rounds (no conflict ping-pong),
//      every device ends with status "idle"
//   Q  convergence: every device's data equals the server's, except values
//      the server refused (they stay on that device only, recorded in
//      cfg.refused); the refusal never keeps other changes out (= the
//      quarantine never blocks pulls)
//   Q  no edit lost without a reported conflict: every edit (deletions
//      included) is the server's final version, or was knowingly
//      overwritten (some device held it when making a later edit), or was
//      shown in a conflict dialog, or was dropped by a re-join (documented:
//      joining replaces the device's data). A resurrected deleted item
//      fails this for the deletion.
//   Q  paging: the pages of GET /api/changes (limit 1) concatenate to the
//      unpaged answer, from 0 and from every device's revision
// Each edit writes a unique id into the value (the note, or the settings'
// first name), so the server's final value says exactly which edit won.
//
// Generator: 3 day keys + settings (few keys = many conflicts), up to 30
// commands, conflict choice per device ("mine"/"theirs"), page size 1..3 or
// 1000. Runs: 500 (~2-5 s; 30 000 passed once locally).
//
// Bug found (fixed in sync.js, regression examples below): a push whose
// answer was lost left the device without a record that the server had
// applied it. Minimal counterexample: edit(A, day, p1), sync(A, drop@0),
// edit(A, day, delete) -> the deletion was never sent (the day wasn't in
// A's base) and the next pull brought the day back. Changing the day
// instead showed a conflict dialog against A's own write; undoing back to
// the synced value was silently overwritten. Now sent changes are kept in
// cfg.inflight until their answer is known.
//
// Not bugs, by design (the property allows for them): paged answers from 0
// carry tombstones after the first page; joining replaces unsent data.
// node:assert in the hot paths: Playwright's expect() captures a stack per
// call, which costs more than the requests themselves here.
const assert = require("node:assert/strict");
const { test, expect } = require("@playwright/test");
const fc = require("fast-check");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createInProcessServer } = require("../support/fake-d1");
const { assertProperty } = require("../support/property");

const NUM_RUNS = 500;
const API = "https://api.test";
const SYNC_SOURCE = fs.readFileSync(path.join(__dirname, "..", "..", "sync.js"), "utf8");

// sync.js in its own context with one change to its environment: the
// delayed sync schedule() arms (800 ms) never fires, so nothing runs between
// commands that the command sequence didn't ask for. Request timeouts work.
function loadSyncModule() {
  const context = {
    crypto: globalThis.crypto,
    btoa,
    AbortController,
    console: { ...console, warn() {} },
    clearTimeout,
    setTimeout: (fn, ms) => (ms === 800 ? 0 : setTimeout(fn, ms)),
  };
  vm.createContext(context);
  vm.runInContext(SYNC_SOURCE, context, { filename: "sync.js" });
  return vm.runInContext("KKSync", context);
}
const KKSync = loadSyncModule();

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

const DAY_KEYS = ["d:2026-03-28", "d:2026-03-29", "d:2026-03-30"];
const KEYS = [...DAY_KEYS, "settings"];

// Values as the app's syncSnapshot() makes them (already in the server's
// normal form), carrying the edit's id; "invalid" ones the server refuses.
function valueFor(key, kind, id) {
  if (key === "settings") {
    const settings = { p1Name: id, p2Name: "Mama", p1Color: "#a3cf8f", p2Color: "#f7dd86" };
    return kind === "invalid" ? { ...settings, p2Color: "red" } : settings;
  }
  switch (kind) {
    case "p1":
      return { o: "p1", n: id };
    case "both":
      return { o: "both", s: "p2", n: id };
    case "note":
      return { n: id };
    case "invalid":
      return { o: "p3", n: id };
    default:
      return null; // delete
  }
}
const idOf = (value) => (value ? (value.n ?? value.p1Name) : null);
const isInvalid = (value) => value !== null && value !== undefined && (value.o === "p3" || value.p2Color === "red");
const plain = (value) => JSON.parse(JSON.stringify(value));

function readCfg(dev) {
  return JSON.parse(dev.storage.getItem("kk.sync") ?? "null");
}

// ---------------------------------------------------------------- system --

async function createSystem({ choices, pageLimit }) {
  const server = await createInProcessServer();
  const sys = withMethods({
    server,
    devices: [],
    edits: new Map(), // id -> { key, value, parent }
    reported: new Set(), // ids shown in a conflict dialog
    excused: new Set(), // ids dropped by a re-join
    serverVersion: new Map(), // "key@rev" -> id of the edit stored there
    serverRev: 0,
    nextId: 0,
    pageLimit,
  });

  function makeDevice(name, choice) {
    const dev = {
      name,
      choice,
      storage: memoryStorage(),
      data: {},
      held: {}, // key -> id of what the device shows (a deletion's id when absent)
      delId: {}, // key -> id of the device's latest own deletion
      conflictRev: {}, // key -> server revision of the last conflict reported for it
      net: { mode: "ok", count: 0, at: -1 },
      lastRev: 0,
    };
    dev.fetch = async (url, init) => {
      url = url.replace(/limit=1000\b/, `limit=${sys.pageLimit}`);
      const index = dev.net.count++;
      if (dev.net.mode === "offline") throw new TypeError("Failed to fetch");
      const res = await server.fetch(url, init);
      if (init?.method === "POST" && url.endsWith("/api/changes") && res.status === 200) {
        const sent = JSON.parse(init.body).changes;
        const body = await res.clone().json();
        for (const change of sent) {
          if (body.applied.includes(change.key)) {
            const id = change.value === null ? dev.delId[change.key] : idOf(change.value);
            sys.serverVersion.set(`${change.key}@${body.rev}`, id);
          }
        }
        for (const c of body.conflicts) dev.conflictRev[c.key] = c.rev;
      }
      // The server got (and applied) it; the answer never arrives.
      if (dev.net.mode === "drop" && index === dev.net.at) throw new TypeError("Failed to fetch");
      return res;
    };
    dev.makeEngine = () => {
      dev.engine = KKSync.createSyncEngine({
        apiBase: API,
        storage: dev.storage,
        fetchImpl: dev.fetch,
        adapter: {
          snapshot: () => plain(dev.data),
          apply(items, options) {
            if (options.replace) {
              dev.data = {};
              dev.held = {};
            }
            for (const item of items) {
              if (item.value === null) {
                delete dev.data[item.key];
                const rev = item.rev ?? dev.conflictRev[item.key];
                dev.held[item.key] = sys.serverVersion.get(`${item.key}@${rev}`) ?? null;
              } else {
                dev.data[item.key] = plain(item.value);
                dev.held[item.key] = idOf(item.value);
              }
            }
            return true;
          },
          async resolveConflicts(conflicts) {
            for (const c of conflicts) {
              if (dev.held[c.key]) sys.reported.add(dev.held[c.key]);
              const theirs = c.theirs === null ? sys.serverVersion.get(`${c.key}@${dev.conflictRev[c.key]}`) : idOf(c.theirs);
              if (theirs) sys.reported.add(theirs);
            }
            return dev.choice;
          },
          onChange() {},
        },
      });
    };
    dev.makeEngine();
    sys.devices.push(dev);
    return dev;
  }

  const a = makeDevice("A", choices[0]);
  const b = makeDevice("B", choices[1]);
  const c = makeDevice("C", "theirs");
  // A starts with its settings; creating the calendar uploads them.
  sys.edit(a, "settings", "p1");
  const keys = await a.engine.createCalendar();
  await b.engine.join(keys.writeKey, keys.readKey);
  await c.engine.join(keys.readKey);
  return sys;
}

// Methods on the system (kept apart from creation for readability).
function withMethods(sys) {
  sys.newId = () => `e${++sys.nextId}`;
  sys.edit = (dev, key, kind) => {
    if (kind === "delete" && !(key in dev.data)) return; // nothing to delete
    const id = sys.newId();
    const value = valueFor(key, kind, id);
    sys.edits.set(id, { key, value, parent: dev.held[key] ?? null, device: dev.name });
    if (value === null) {
      delete dev.data[key];
      dev.delId[key] = id;
    } else {
      dev.data[key] = value;
    }
    dev.held[key] = id;
  };
  sys.serverRow = (key) => sys.server.db.prepare("SELECT value, rev, deleted FROM items WHERE key = ?1").bind(key).first();
  sys.readServerRev = async () => (await sys.server.db.prepare("SELECT rev FROM calendars").bind().first()).rev;
  sys.withNet = async (dev, net, fn) => {
    dev.net = { count: 0, at: -1, ...net };
    try {
      return await fn();
    } finally {
      dev.net = { mode: "ok", count: 0, at: -1 };
    }
  };
  // Invariant I, after every command.
  sys.checkRevs = async () => {
    const serverRev = await sys.readServerRev();
    assert.ok(serverRev >= sys.serverRev, "server rev never decreases");
    sys.serverRev = serverRev;
    for (const dev of sys.devices) {
      const rev = readCfg(dev)?.rev ?? 0;
      assert.ok(rev >= dev.lastRev, `${dev.name}: rev never decreases`);
      assert.ok(rev <= serverRev, `${dev.name}: rev never ahead of the server`);
      dev.lastRev = rev;
    }
  };
  // A device holding an old key re-joins with the current link (what its
  // user does after a link reset). Joining replaces its data: whatever it
  // had not synced yet is gone, by design.
  sys.rejoin = async (dev, key, readKey = null) => {
    for (const [k, id] of Object.entries(dev.held)) {
      if (sys.edits.get(id)?.device !== dev.name) continue;
      const row = await sys.serverRow(k);
      if (!row || sys.serverVersion.get(`${k}@${row.rev}`) !== id) sys.excused.add(id);
    }
    await dev.engine.join(key, readKey);
  };
  return sys;
}

// -------------------------------------------------------------- commands --

const writer = fc.constantFrom(0, 1);
const anyDevice = fc.constantFrom(0, 1, 2);
const editKind = fc.constantFrom("p1", "both", "note", "invalid", "delete", "p1", "note");

class EditCommand {
  constructor(dev, key, kind) {
    Object.assign(this, { dev, key, kind });
  }
  check = () => true;
  async run(_m, sys) {
    // The app never deletes the settings; the server would accept it.
    const kind = this.key === "settings" && this.kind === "delete" ? "p1" : this.kind;
    sys.edit(sys.devices[this.dev], this.key, kind);
    await sys.checkRevs();
  }
  toString = () => `edit(${"ABC"[this.dev]}, ${this.key}, ${this.kind})`;
}

// Undo after a sync: back to the value this device last synced (its base),
// i.e. an older value, not a new one. Recorded as an edit of its own ("r…").
class RevertCommand {
  constructor(dev, key) {
    Object.assign(this, { dev, key });
  }
  check = () => true;
  async run(_m, sys) {
    const dev = sys.devices[this.dev];
    const base = readCfg(dev)?.base?.[this.key] ?? null;
    if (JSON.stringify(base) === JSON.stringify(dev.data[this.key] ?? null)) return;
    const id = `r${++sys.nextId}`;
    sys.edits.set(id, { key: this.key, value: base, parent: dev.held[this.key] ?? null, device: dev.name });
    if (base === null) {
      delete dev.data[this.key];
      dev.delId[this.key] = id;
    } else {
      dev.data[this.key] = plain(base);
    }
    dev.held[this.key] = id;
    await sys.checkRevs();
  }
  toString = () => `revert(${"ABC"[this.dev]}, ${this.key})`;
}

class SyncCommand {
  constructor(dev, net) {
    Object.assign(this, { dev, net });
  }
  check = () => true;
  async run(_m, sys) {
    const dev = sys.devices[this.dev];
    await sys.withNet(dev, this.net, () => dev.engine.sync());
    await sys.checkRevs();
  }
  toString = () => `sync(${"ABC"[this.dev]}${this.net.mode === "ok" ? "" : `, ${this.net.mode}${this.net.mode === "drop" ? `@${this.net.at}` : ""}`})`;
}

class ConcurrentSyncCommand {
  constructor(first, second) {
    Object.assign(this, { first, second });
  }
  check = () => this.first !== this.second;
  async run(_m, sys) {
    await Promise.all([sys.devices[this.first].engine.sync(), sys.devices[this.second].engine.sync()]);
    await sys.checkRevs();
  }
  toString = () => `sync2(${"ABC"[this.first]}, ${"ABC"[this.second]})`;
}

class RestartCommand {
  constructor(dev) {
    this.dev = dev;
  }
  check = () => true;
  async run(_m, sys) {
    sys.devices[this.dev].makeEngine();
    await sys.checkRevs();
  }
  toString = () => `restart(${"ABC"[this.dev]})`;
}

class RotateCommand {
  constructor(dev, which, drop) {
    Object.assign(this, { dev, which, drop });
  }
  check = () => true;
  async run(_m, sys) {
    const [a, b, c] = sys.devices;
    const dev = sys.devices[this.dev];
    const rotate = () => (this.which === "read" ? dev.engine.rotateReadKey() : dev.engine.rotateWriteKey());
    // With a lost answer, the engine finds out right away by trying the new key.
    await sys
      .withNet(dev, this.drop ? { mode: "drop", at: 0 } : { mode: "ok" }, rotate)
      .catch((err) => assert.equal(err.kind, "offline", "only a lost answer may fail the rotation"));
    assert.equal(dev.engine.hasPendingKey(), false, "the rotation is settled");
    if (this.which === "read") {
      await sys.rejoin(c, dev.engine.readKey());
    } else {
      const other = dev === a ? b : a;
      // The other parent's old link is refused now ...
      await other.engine.sync();
      assert.equal(other.engine.status().state, "unauthorized");
      // ... until they open the new one.
      await sys.rejoin(other, dev.engine.key(), dev.engine.readKey());
    }
    await sys.checkRevs();
  }
  toString = () => `rotate(${"ABC"[this.dev]}, ${this.which}${this.drop ? ", answer lost" : ""})`;
}

const commandArbs = [
  fc.tuple(writer, fc.constantFrom(...KEYS), editKind).map(([d, k, kind]) => new EditCommand(d, k, kind)),
  fc.tuple(writer, fc.constantFrom(...KEYS)).map(([d, k]) => new RevertCommand(d, k)),
  anyDevice.map((d) => new SyncCommand(d, { mode: "ok" })),
  anyDevice.map((d) => new SyncCommand(d, { mode: "ok" })),
  fc.tuple(anyDevice, anyDevice).map(([x, y]) => new ConcurrentSyncCommand(x, y)),
  anyDevice.map((d) => new SyncCommand(d, { mode: "offline" })),
  fc.tuple(anyDevice, fc.integer({ min: 0, max: 3 })).map(([d, at]) => new SyncCommand(d, { mode: "drop", at })),
  anyDevice.map((d) => new RestartCommand(d)),
  fc.tuple(writer, fc.constantFrom("read", "write"), fc.boolean()).map(([d, which, drop]) => new RotateCommand(d, which, drop)),
];

// ------------------------------------------------------------ quiescence --

async function quiesce(sys) {
  const fingerprint = async () =>
    JSON.stringify([await sys.readServerRev(), sys.devices.map((d) => [d.data, readCfg(d).rev])]);
  let before = await fingerprint();
  for (let round = 0; round < 6; round++) {
    for (const dev of sys.devices) await dev.engine.sync();
    await sys.checkRevs();
    const after = await fingerprint();
    if (after === before) return;
    before = after;
  }
  throw new Error("no quiescence after 6 sync rounds");
}

async function changesFrom(sys, key, since, limit) {
  const items = [];
  for (;;) {
    const query = `since=${since}${limit ? `&limit=${limit}` : ""}`;
    const res = await (await sys.server.fetch(`${API}/api/changes?${query}`, { headers: { Authorization: `Bearer ${key}` } })).json();
    items.push(...res.items);
    if (!res.hasMore) return { items, rev: res.rev };
    since = res.cursor;
  }
}

async function checkQuiescent(sys) {
  const serverRev = await sys.readServerRev();
  const rows = sys.server.db.prepare("SELECT key, value, rev, deleted FROM items").bind();
  const serverItems = {};
  const serverIds = {};
  for (const row of (await rows.all()).results) {
    serverIds[row.key] = sys.serverVersion.get(`${row.key}@${row.rev}`);
    assert.notEqual(serverIds[row.key], undefined, `every stored version is traceable (${row.key}@${row.rev})`);
    if (!row.deleted) serverItems[row.key] = JSON.parse(row.value);
  }

  for (const dev of sys.devices) {
    const cfg = readCfg(dev);
    assert.equal(dev.engine.status().state, "idle", `${dev.name} ends idle`);
    assert.equal(cfg.rev, serverRev, `${dev.name} is at the server's revision`);
    for (const key of KEYS) {
      const mine = dev.data[key];
      if (isInvalid(mine)) {
        // Quarantined: stays on this device, recorded, never sent again.
        assert.equal(cfg.refused[key], KKSync.stableStringify(mine), `${dev.name}: ${key} refused`);
        continue;
      }
      assert.deepEqual(mine ?? null, serverItems[key] ?? null, `${dev.name}: ${key} converged`);
    }
  }

  const storedIds = new Set(sys.serverVersion.values());
  for (const [id, edit] of sys.edits) {
    if (isInvalid(edit.value)) continue;
    // A deletion holds when the item is gone (whoever's deletion is stored)
    // or -- if it never reached the server, i.e. it removed a value that
    // only ever existed on this device -- when that value didn't come back.
    // A revert restores an older value, which carries the older edit's id.
    const stored = storedIds.has(id);
    const won =
      edit.value === null
        ? !(edit.key in serverItems) || (!stored && serverIds[edit.key] !== edit.parent)
        : [id, idOf(edit.value)].includes(serverIds[edit.key]);
    // Knowingly overwritten: a later edit was made on top of it. For a
    // revert that includes edits on top of the older value it restored.
    const restored = edit.value === null ? null : idOf(edit.value);
    const overwritten = [...sys.edits.values()].some((other) => other.parent === id || (restored && other.parent === restored));
    const reported = sys.reported.has(id) || (edit.value !== null && sys.reported.has(idOf(edit.value)));
    const ok = won || overwritten || reported || sys.excused.has(id);
    assert.equal(ok, true, `edit ${id} (${edit.key} = ${JSON.stringify(edit.value)}) lost without a conflict`);
  }

  const writeKey = sys.devices[0].engine.key();
  const sinces = [0, ...new Set(sys.devices.map((d) => d.lastRev))];
  for (const since of sinces) {
    const unpaged = await changesFrom(sys, writeKey, since, null);
    const paged = await changesFrom(sys, writeKey, since, 1);
    // From 0 the unpaged answer leaves tombstones out (nothing to delete on
    // a first sync); pages after the first ask with since > 0 and carry them
    // (documented in listChanges). Applied, both give the same calendar.
    if (since === 0) paged.items = paged.items.filter((item) => !item.deleted);
    assert.deepEqual(paged, unpaged, `pages from ${since} equal the unpaged answer`);
  }
}

// One command sequence through the same checks as the property.
async function runScenario(setup, commands) {
  const sys = await createSystem(setup);
  await fc.asyncModelRun(() => ({ model: {}, real: sys }), commands);
  await quiesce(sys);
  await checkQuiescent(sys);
  sys.server.db.close();
  return sys;
}

// Shrunk counterexamples the property found, kept as fixed examples.
test.describe("sync engine regressions", () => {
  const setup = { choices: ["theirs", "theirs"], pageLimit: 1000 };
  const DAY = DAY_KEYS[0];

  // The push reached the server, its answer didn't; the day is cleared
  // before the next sync. Before the fix the deletion was never sent (the
  // device had no record of the day as synced) and the day came back.
  test("a day cleared after a push whose answer was lost stays cleared", async () => {
    const sys = await runScenario(setup, [
      new EditCommand(0, DAY, "p1"),
      new SyncCommand(0, { mode: "drop", at: 0 }),
      new EditCommand(0, DAY, "delete"),
    ]);
    expect(sys.devices.map((d) => d.data[DAY] ?? null)).toEqual([null, null, null]);
    expect(sys.reported.size, "no conflict dialog for the device's own write").toBe(0);
  });

  // Same, but the day is changed again: the device must not be shown a
  // conflict against its own earlier (lost-answer) write.
  test("a day changed after a push whose answer was lost syncs without a conflict", async () => {
    const sys = await runScenario(setup, [
      new EditCommand(0, DAY, "p1"),
      new SyncCommand(0, { mode: "drop", at: 0 }),
      new EditCommand(0, DAY, "note"),
    ]);
    expect(sys.devices.map((d) => d.data[DAY])).toEqual(Array(3).fill({ n: "e3" }));
    expect(sys.reported.size).toBe(0);
  });

  // The edit is undone (back to the synced value) before the next sync.
  test("reverting to the synced value after a push whose answer was lost keeps the revert", async () => {
    const sys = await runScenario(setup, [
      new EditCommand(0, DAY, "p1"),
      new SyncCommand(0, { mode: "ok" }),
      new EditCommand(0, DAY, "note"),
      new SyncCommand(0, { mode: "drop", at: 0 }),
      new RevertCommand(0, DAY),
    ]);
    expect(sys.devices.map((d) => d.data[DAY])).toEqual(Array(3).fill({ o: "p1", n: "e2" }));
    expect(sys.reported.size).toBe(0);
  });
});

test.describe("sync engine model (3 devices, real worker on SQLite)", () => {
  test("converges, loses no edit silently, keeps revisions monotonic, pages correctly", async () => {
    test.setTimeout(60_000); // ~2-5 s
    await assertProperty(
      fc.asyncProperty(
        fc.record({
          choices: fc.tuple(fc.constantFrom("mine", "theirs"), fc.constantFrom("mine", "theirs")),
          pageLimit: fc.constantFrom(1, 2, 3, 1000),
        }),
        fc.commands(commandArbs, { maxCommands: 30 }),
        async (setup, commands) => {
          const sys = await createSystem(setup);
          await fc.asyncModelRun(() => ({ model: {}, real: sys }), commands);
          await quiesce(sys);
          await checkQuiescent(sys);
          sys.server.db.close();
        }
      ),
      NUM_RUNS
    );
  });
});
