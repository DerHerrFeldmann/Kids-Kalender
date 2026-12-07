// The single hourly cron (wrangler.toml "0 * * * *"): what it runs when, on
// normal and daylight-saving days, how a slot with more devices than one run
// may send is finished by the following runs, and what the health check
// makes of that. The push transport is replaced (`send`) except in the
// subrequest budget test, which mocks only the final fetch.
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CRON_TASKS, berlinClock, healthStatus, MAINTENANCE_HOUR, pushSlot, runScheduled } from "../src/cron.js";
import { PUSH_BATCH_MAX, PUSH_DEFERRED_RUNS_MAX } from "../src/limits.js";
import { newCalendar } from "./helpers.js";

afterEach(() => vi.restoreAllMocks());

const HOUR = 3600000;

async function meta() {
  const { results } = await env.DB.prepare("SELECT key, value FROM meta").all();
  return Object.fromEntries(results.map((r) => [r.key, r.value]));
}

// `n` subscriptions spread over calendars of at most 10 (the API's cap),
// with handover data synced at `syncedAt` so they are due.
async function seedSubscriptions(n, syncedAt) {
  const statements = [];
  for (let c = 0; c * 10 < n; c++) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO calendars (write_hash, read_hash, handovers, handovers_synced_at, created_at, last_active_at)
         VALUES (?1, ?2, '[]', ?3, ?3, ?3)`
      ).bind(`w${c}`, `r${c}`, syncedAt)
    );
    for (let i = c * 10; i < Math.min(n, c * 10 + 10); i++) {
      statements.push(
        env.DB.prepare(
          `INSERT INTO push_subscriptions (id, calendar_id, subscription, created_at, lang)
           VALUES (?1, (SELECT id FROM calendars WHERE write_hash = ?2), ?3, ?4, 'de')`
        ).bind(`sub${String(i).padStart(4, "0")}`, `w${c}`, JSON.stringify({ endpoint: `https://push.example/${i}` }), syncedAt)
      );
    }
  }
  await env.DB.batch(statements);
}

function recordingSend(outcome = () => "sent") {
  const sends = [];
  const send = vi.fn(async (_env, sub) => {
    sends.push(sub.endpoint);
    return outcome(sub);
  });
  return { send, sends };
}

const quiet = () => vi.spyOn(console, "log").mockImplementation(() => {});

describe("Berlin clock and slots", () => {
  it.each([
    ["2026-01-15T23:00:00Z", "2026-01-16", 0, "2026-01-16:00"],
    ["2026-01-15T11:00:00Z", "2026-01-15", 12, "2026-01-15:12"],
    ["2026-07-15T22:00:00Z", "2026-07-16", 0, "2026-07-16:00"],
    ["2026-07-15T10:00:00Z", "2026-07-15", 12, "2026-07-15:12"],
    ["2026-07-15T09:59:59Z", "2026-07-15", 11, "2026-07-15:00"],
    // Fall back: 02:00-02:59 happens twice, 03:00 once.
    ["2026-10-25T00:00:00Z", "2026-10-25", 2, "2026-10-25:00"],
    ["2026-10-25T01:00:00Z", "2026-10-25", 2, "2026-10-25:00"],
    ["2026-10-25T02:00:00Z", "2026-10-25", 3, "2026-10-25:00"],
    // Spring forward: 02:00-02:59 doesn't exist.
    ["2027-03-28T00:00:00Z", "2027-03-28", 1, "2027-03-28:00"],
    ["2027-03-28T01:00:00Z", "2027-03-28", 3, "2027-03-28:00"],
  ])("%s is %s, hour %i, slot %s", (iso, dateKey, hour, slot) => {
    const clock = berlinClock(new Date(iso));
    expect(clock).toEqual({ dateKey, hour });
    expect(pushSlot(clock)).toBe(slot);
  });
});

// Runs the real tasks every full hour from `from` to `to` (exclusive), the
// way Cloudflare would, and records what happened when.
async function simulateHours(from, to, { send } = {}) {
  const tasks = CRON_TASKS.map((t) => ({ ...t, run: vi.fn(t.run) }));
  const runs = [];
  for (let t = Date.parse(from); t < Date.parse(to); t += HOUR) {
    const now = new Date(t);
    const before = send.mock.calls.length;
    await runScheduled(env, { now, send }, tasks);
    runs.push({ now, clock: berlinClock(now), sent: send.mock.calls.length - before });
  }
  const ran = (name) => tasks.find((t) => t.name === name).run.mock.calls.map(([, { now }]) => berlinClock(now));
  return { runs, ran };
}

describe.each([
  ["fall back (2026-10-25)", "2026-10-23T22:00:00Z", "2026-10-26T23:00:00Z"],
  ["spring forward (2027-03-28)", "2027-03-26T23:00:00Z", "2027-03-29T22:00:00Z"],
])("an hourly cron across %s", (_label, from, to) => {
  it("sends exactly once per device and slot, at 00:00 and 12:00 Berlin time, and cleans up once a day", async () => {
    quiet();
    await seedSubscriptions(3, from);
    const { send } = recordingSend();
    const { runs, ran } = await simulateHours(from, to, { send });

    const sending = runs.filter((r) => r.sent > 0);
    expect(sending.every((r) => r.sent === 3)).toBe(true);
    expect(sending.map((r) => `${r.clock.dateKey} ${r.clock.hour}`)).toEqual(
      [...new Set(runs.map((r) => r.clock.dateKey))].flatMap((d) => [`${d} 0`, `${d} 12`])
    );
    // Exactly one slot per 12 hours: one start per Berlin half day.
    for (let i = 1; i < sending.length; i++) {
      const gapHours = (sending[i].now - sending[i - 1].now) / HOUR;
      expect([11, 12, 13]).toContain(gapHours); // 11/13 across the DST switch
    }
    // Each device got each slot's notification once (Berlin dates in range x 2).
    const days = new Set(runs.map((r) => r.clock.dateKey)).size;
    expect(send).toHaveBeenCalledTimes(3 * 2 * days);
    const maintenance = ran("expiry");
    expect(maintenance.map((c) => c.hour)).toEqual(Array(days).fill(MAINTENANCE_HOUR));
    expect(new Set(maintenance.map((c) => c.dateKey)).size).toBe(days);
    expect(ran("throttle")).toEqual(maintenance);
    // The heartbeat is written by every run.
    expect((await meta())["cron.lastRunAt"]).toBe(runs.at(-1).now.toISOString());
  });
});

describe("a slot with more devices than one run may send", () => {
  it(`is finished by the following hours, ${PUSH_BATCH_MAX} at a time, without double sends`, async () => {
    quiet();
    const n = 2 * PUSH_BATCH_MAX + 10;
    await seedSubscriptions(n, "2026-05-09T00:00:00Z");
    const { send, sends } = recordingSend();
    const { runs } = await simulateHours("2026-05-09T22:00:00Z", "2026-05-10T10:00:00Z", { send }); // 00:00-11:00
    expect(runs.map((r) => r.sent)).toEqual([PUSH_BATCH_MAX, PUSH_BATCH_MAX, 10, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(new Set(sends).size).toBe(n);
    const m = await meta();
    expect(m["cron.pushSlot"]).toBe("2026-05-10:00");
    expect(m["cron.lastPushDeferred"]).toBe("0");
    expect(m["cron.pushDeferredRuns"]).toBe("0");
    const health = await healthStatus(env, { strict: true, now: runs.at(-1).now });
    expect(health.status).toBe(200);
  });

  it("starves nobody over many slots, even when every slot overflows", async () => {
    quiet();
    const n = PUSH_BATCH_MAX + 5;
    await seedSubscriptions(n, "2026-05-09T00:00:00Z");
    const { send, sends } = recordingSend();
    await simulateHours("2026-05-09T22:00:00Z", "2026-05-11T22:00:00Z", { send }); // 4 slots
    const perDevice = new Map();
    for (const e of sends) perDevice.set(e, (perDevice.get(e) ?? 0) + 1);
    expect(perDevice.size).toBe(n);
    expect([...perDevice.values()].every((count) => count === 4)).toBe(true);
  });

  it(`turns strict health red after ${PUSH_DEFERRED_RUNS_MAX} runs in a row left devices waiting, green once done`, async () => {
    quiet();
    await seedSubscriptions(4 * PUSH_BATCH_MAX + 1, "2026-05-09T00:00:00Z");
    const { send } = recordingSend();
    const statuses = [];
    for (let h = 0; h < 6; h++) {
      const now = new Date(Date.parse("2026-05-09T22:00:00Z") + h * HOUR);
      await runScheduled(env, { now, send });
      const res = await healthStatus(env, { strict: true, now });
      statuses.push([res.status, res.body.cron.lastPushDeferred, res.body.cron.pushDeferredRuns]);
    }
    const B = PUSH_BATCH_MAX;
    expect(statuses).toEqual([
      [200, 3 * B + 1, 1],
      [200, 2 * B + 1, 2],
      [503, B + 1, 3],
      [503, 1, 4],
      [200, 0, 0],
      [200, 0, 0], // 05:00: nothing left, nothing sent
    ]);
    // Plain health stays 200 throughout.
    expect((await healthStatus(env, { strict: false, now: new Date("2026-05-10T00:30:00Z") })).status).toBe(200);
  });
});

describe("push failures in the heartbeat", () => {
  const midnight = new Date("2026-05-09T22:00:00Z"); // 00:00 Berlin

  it("a run where every send failed is a failed run", async () => {
    quiet();
    vi.spyOn(console, "error").mockImplementation(() => {});
    await seedSubscriptions(3, "2026-05-09T00:00:00Z");
    const { send } = recordingSend(() => "failed");
    await expect(runScheduled(env, { now: midnight, send })).rejects.toThrow(/countdown: all 3 push sends failed/);
    const m = await meta();
    expect(m["cron.lastRunOk"]).toBe("0");
    expect(m["cron.lastPushFailed"]).toBe("3");
    const res = await healthStatus(env, { strict: true, now: midnight });
    expect(res.status).toBe(503);
    expect(res.body.cron).toMatchObject({ lastRunOk: false, lastPushFailed: 3, lastPushDeferred: 0 });
    expect(JSON.stringify(res.body)).not.toMatch(/sends failed|countdown/);
  });

  it("some failures next to successful sends are reported but not a failed run", async () => {
    const logged = quiet();
    await seedSubscriptions(3, "2026-05-09T00:00:00Z");
    const { send } = recordingSend((sub) => (sub.endpoint.endsWith("/1") ? "failed" : "sent"));
    await runScheduled(env, { now: midnight, send });
    const m = await meta();
    expect(m["cron.lastRunOk"]).toBe("1");
    expect(m["cron.lastPushFailed"]).toBe("1");
    expect((await healthStatus(env, { strict: true, now: midnight })).status).toBe(200);
    // One structured summary line per push run, counts only.
    const summary = logged.mock.calls.map(([line]) => JSON.parse(line)).find((l) => l.msg === "push run");
    expect(summary).toMatchObject({
      level: "info",
      app: "apartogether",
      ctx: { slot: "2026-05-10:00", sent: 2, failed: 1, gone: 0, expired: 0, deferred: 0 },
    });
    expect(typeof summary.ctx.durationMs).toBe("number");
    expect(JSON.stringify(logged.mock.calls)).not.toContain("push.example");
  });

  it("records a throwing push run as pending, so the following hour retries it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    quiet();
    await seedSubscriptions(2, "2026-05-09T00:00:00Z");
    const { send } = recordingSend();
    let failNext = true;
    const flaky = {
      ...env,
      DB: {
        prepare: (sql) => env.DB.prepare(sql),
        batch: async (statements) => {
          if (failNext) {
            failNext = false;
            throw new Error("D1_ERROR: overloaded");
          }
          return env.DB.batch(statements);
        },
      },
    };
    await expect(runScheduled(flaky, { now: midnight, send })).rejects.toThrow(/countdown: Error: D1_ERROR/);
    const m = await meta();
    expect(m).toMatchObject({ "cron.pushSlot": "2026-05-10:00", "cron.pushPending": "1", "cron.lastRunOk": "0" });
    await runScheduled(env, { now: new Date(midnight.getTime() + HOUR), send });
    expect(send).toHaveBeenCalledTimes(2);
    expect((await meta())["cron.pushPending"]).toBe("0");

    // A slot still pending at the end of its half day is not continued in the next one.
    await env.DB.prepare("UPDATE meta SET value = '1' WHERE key = 'cron.pushPending'").run();
    await env.DB.prepare("UPDATE push_subscriptions SET last_notified_slot = NULL").run();
    await runScheduled(env, { now: new Date(midnight.getTime() + 13 * HOUR), send }); // 13:00
    expect(send).toHaveBeenCalledTimes(2);
  });
});

// Counts what the Workers platform counts as subrequests: every fetch, and
// every D1 call (a batch() is one call however many statements it holds).
function countingDb(db) {
  const counts = { d1: 0 };
  const targets = new WeakMap();
  const wrap = (stmt) => {
    const proxy = new Proxy(stmt, {
      get(target, prop) {
        if (prop === "bind") return (...args) => wrap(target.bind(...args));
        if (["all", "first", "run", "raw"].includes(prop)) {
          return (...args) => {
            counts.d1++;
            return target[prop](...args);
          };
        }
        const value = target[prop];
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    targets.set(proxy, stmt);
    return proxy;
  };
  return {
    counts,
    db: {
      prepare: (sql) => wrap(db.prepare(sql)),
      batch: (statements) => {
        counts.d1++;
        return db.batch(statements.map((s) => targets.get(s) ?? s));
      },
    },
  };
}

describe("Workers Free subrequest budget (50 per invocation)", () => {
  it.each([
    ["a slot start", "2026-05-09T22:00:00Z"],
    ["a continued slot at the clean-up hour", "2026-05-10T01:00:00Z"],
  ])("%s stays under it with the real transport", async (_label, iso) => {
    quiet();
    // Real key material, so the real sendWebPush encrypts and signs; only fetch is mocked.
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const keys = { p256dh: b64url(raw), auth: b64url(crypto.getRandomValues(new Uint8Array(16))) };
    await seedSubscriptions(3 * PUSH_BATCH_MAX, "2026-05-09T00:00:00Z");
    await env.DB.prepare("UPDATE push_subscriptions SET subscription = json_set(subscription, '$.keys', json(?1))")
      .bind(JSON.stringify(keys))
      .run();
    await env.DB.prepare("INSERT INTO meta (key, value) VALUES ('cron.pushSlot', '2026-05-10:00'), ('cron.pushPending', '1')").run();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 201 }));
    const { counts, db } = countingDb(env.DB);
    await runScheduled({ ...env, DB: db }, { now: new Date(iso) });
    expect(fetchSpy).toHaveBeenCalledTimes(PUSH_BATCH_MAX);
    const isCleanup = berlinClock(new Date(iso)).hour === MAINTENANCE_HOUR;
    // state read, 2 countdown batches, heartbeat (+ expiry and throttle purge at 03:00)
    expect(counts.d1).toBe(isCleanup ? 6 : 4);
    expect(fetchSpy.mock.calls.length + counts.d1).toBeLessThanOrEqual(50);
  });
});
