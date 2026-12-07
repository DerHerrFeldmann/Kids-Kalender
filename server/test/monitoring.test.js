import { env } from "cloudflare:workers";
import { createScheduledController } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.js";
import { healthStatus, runScheduled } from "../src/cron.js";
import { sanitizeErrorMessage } from "../src/log.js";
import { CRON_ERROR_MAX_LENGTH, CRON_STALE_HOURS } from "../src/limits.js";
import { api, newCalendar } from "./helpers.js";

afterEach(() => vi.restoreAllMocks());

const HOUR = 3600000;
const MINUTE = 60000;
const fixedNow = new Date("2026-05-10T11:00:00Z");

// Each log line is one JSON object (src/log.js).
const lines = (spy) => spy.mock.calls.map(([line]) => JSON.parse(line));

async function meta() {
  const { results } = await env.DB.prepare("SELECT key, value FROM meta ORDER BY key").all();
  return Object.fromEntries(results.map((r) => [r.key, r.value]));
}

async function setHeartbeat(lastRunAt, ok = "1") {
  await env.DB.batch([
    env.DB.prepare("INSERT INTO meta (key, value) VALUES ('cron.lastRunAt', ?1)").bind(lastRunAt.toISOString()),
    env.DB.prepare("INSERT INTO meta (key, value) VALUES ('cron.lastRunOk', ?1)").bind(ok),
  ]);
}

const okTask = (name) => ({ name, run: vi.fn(async () => {}) });

describe("cron heartbeat", () => {
  it("records a successful run", async () => {
    const tasks = [okTask("a"), okTask("b")];
    await runScheduled(env, { now: fixedNow }, tasks);
    expect(tasks[0].run).toHaveBeenCalledOnce();
    expect(tasks[1].run).toHaveBeenCalledOnce();
    expect(await meta()).toEqual({
      "cron.lastError": "",
      "cron.lastRunAt": "2026-05-10T11:00:00.000Z",
      "cron.lastRunOk": "1",
    });
  });

  it("records a failed run, still runs the other sub-tasks, and rethrows", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const after = okTask("purge");
    const tasks = [
      okTask("countdown"),
      { name: "expiry", run: async () => { throw new Error("D1_ERROR: database is locked"); } },
      after,
    ];
    await expect(runScheduled(env, { now: fixedNow }, tasks)).rejects.toThrow(/expiry/);
    expect(after.run).toHaveBeenCalledOnce();
    const m = await meta();
    expect(m["cron.lastRunOk"]).toBe("0");
    expect(m["cron.lastRunAt"]).toBe("2026-05-10T11:00:00.000Z");
    expect(m["cron.lastError"]).toBe("expiry: Error: D1_ERROR: database is locked");
    expect(lines(logged)).toEqual([
      { level: "error", app: "apartogether", msg: "cron task failed: expiry", error: "Error: D1_ERROR: database is locked" },
    ]);
  });

  it("a later successful run clears the failure, without duplicating rows (upsert)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = { name: "countdown", run: async () => { throw new Error("boom"); } };
    await expect(runScheduled(env, { now: fixedNow }, [failing])).rejects.toThrow();
    const later = new Date(fixedNow.getTime() + 12 * HOUR);
    await runScheduled(env, { now: later }, [okTask("countdown")]);
    await runScheduled(env, { now: later }, [okTask("countdown")]);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM meta").first()).n).toBe(3);
    expect(await meta()).toEqual({
      "cron.lastError": "",
      "cron.lastRunAt": later.toISOString(),
      "cron.lastRunOk": "1",
    });
  });

  it("the real scheduled handler writes the heartbeat even when a sub-task's SQL fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await newCalendar();
    // A DB whose calendar-expiry DELETE fails; everything else goes to the real database.
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql) => {
            if (sql.startsWith("DELETE FROM calendars WHERE last_active_at")) throw new Error("no such table: calendars");
            return target.prepare(sql);
          };
        }
        const value = target[prop];
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    // 03:00 Berlin time: the daily clean-up (with the expiry) is due.
    const controller = createScheduledController({ scheduledTime: Date.parse("2026-05-10T01:00:00Z"), cron: "0 * * * *" });
    await expect(worker.scheduled(controller, { ...env, DB: db })).rejects.toThrow();
    const m = await meta();
    expect(m["cron.lastRunOk"]).toBe("0");
    expect(m["cron.lastError"]).toMatch(/^expiry: /);
  });

  it("the real scheduled handler records success", async () => {
    await worker.scheduled(createScheduledController({ scheduledTime: fixedNow.getTime() }), env);
    expect((await meta())["cron.lastRunOk"]).toBe("1");
  });

  it("logs and throws when the heartbeat itself can't be written", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = { batch: async () => { throw new Error("no such table: meta"); } , prepare: (sql) => env.DB.prepare(sql) };
    await expect(runScheduled({ ...env, DB: db }, { now: fixedNow }, [okTask("a")])).rejects.toThrow(
      "cron heartbeat write failed"
    );
    expect(lines(logged)).toContainEqual({
      level: "error",
      app: "apartogether",
      msg: "cron heartbeat write failed",
      error: "Error: no such table: meta",
    });
  });

  it("never logs push endpoints or key material", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const endpoint = "https://fcm.googleapis.com/fcm/send/device-token-1234567890abcdefghij";
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new TypeError(`fetch to ${endpoint} failed`));
    const { sendWebPush } = await import("../src/push.js");
    const p256dh = "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM";
    const auth = "tBHItJI5svbpez7KI4CCXg";
    await sendWebPush(env, { endpoint, keys: { p256dh, auth } }, { title: "t" });
    const text = JSON.stringify(logged.mock.calls);
    expect(logged).toHaveBeenCalled();
    expect(lines(logged)[0]).toMatchObject({ level: "error", app: "apartogether", msg: "push send failed" });
    expect(text).not.toContain("googleapis");
    expect(text).not.toContain("device-token");
    expect(text).not.toContain(p256dh);
  });

  it("logs unhandled request errors with method and path only", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const key = "K".repeat(43);
    const res = await worker.fetch(
      new Request("https://api.test/api/changes?since=0", { headers: { Authorization: `Bearer ${key}` } }),
      { ...env, DB: { prepare() { throw new Error(`D1 failure for ${key}`); } } }
    );
    expect(res.status).toBe(500);
    expect(lines(logged)).toEqual([
      { level: "error", app: "apartogether", msg: "unhandled error: GET /api/changes", error: "Error: D1 failure for <redacted>" },
    ]);
  });

  it("keeps lastError short and free of URLs and key-like tokens", () => {
    const key = "A".repeat(43);
    const msg = sanitizeErrorMessage(
      new TypeError(`fetch https://fcm.googleapis.com/fcm/send/abc123?x=1 failed for ${key} ${"x ".repeat(300)}`)
    );
    expect(msg.length).toBeLessThanOrEqual(CRON_ERROR_MAX_LENGTH);
    expect(msg).not.toContain("googleapis");
    expect(msg).not.toContain(key);
    expect(msg.startsWith("TypeError: fetch <url> failed for <redacted>")).toBe(true);
    expect(sanitizeErrorMessage("plain")).toBe("plain");
  });
});

describe("health", () => {
  it("reports cron null before the first run, in both modes", async () => {
    expect((await api("GET", "/api/health")).body).toEqual({ ok: true, cron: null });
    const strict = await api("GET", "/api/health?strict=1");
    expect(strict.status).toBe(200);
    expect(strict.body).toEqual({ ok: true, cron: null });
  });

  it("reports the last run after the cron ran", async () => {
    await worker.scheduled(createScheduledController({ scheduledTime: Date.now() - 2 * HOUR }), env);
    const res = await api("GET", "/api/health");
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(Object.keys(res.body.cron).sort()).toEqual([
      "ageHours",
      "lastPushDeferred",
      "lastPushFailed",
      "lastRunAt",
      "lastRunOk",
      "pushDeferredRuns",
    ]);
    expect(res.body.cron.lastRunOk).toBe(true);
    expect(res.body.cron.ageHours).toBe(2);
  });

  it.each([
    ["ok at 25h59m", CRON_STALE_HOURS * HOUR - MINUTE, "1", 200, 26],
    ["stale at 26h01m", CRON_STALE_HOURS * HOUR + MINUTE, "1", 503, 26],
    ["failed run", 1 * HOUR, "0", 503, 1],
  ])("strict mode: %s", async (_label, age, ok, status, ageHours) => {
    await setHeartbeat(new Date(fixedNow.getTime() - age), ok);
    const result = await healthStatus(env, { strict: true, now: fixedNow });
    expect(result.status).toBe(status);
    expect(result.body.ok).toBe(status === 200);
    expect(result.body.cron).toEqual({
      lastRunAt: new Date(fixedNow.getTime() - age).toISOString(),
      ageHours,
      lastRunOk: ok === "1",
      lastPushFailed: 0,
      lastPushDeferred: 0,
      pushDeferredRuns: 0,
    });
    // Without strict the same state stays a plain 200 / ok:true.
    const relaxed = await healthStatus(env, { strict: false, now: fixedNow });
    expect(relaxed.status).toBe(200);
    expect(relaxed.body.ok).toBe(true);
  });

  it("strict mode over HTTP: stale => 503 with CORS and no-store, fresh => 200", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(fixedNow);
      await setHeartbeat(new Date(fixedNow.getTime() - (CRON_STALE_HOURS * HOUR + MINUTE)));
      const stale = await api("GET", "/api/health?strict=1", { origin: "https://apartogether.de" });
      expect(stale.status).toBe(503);
      expect(stale.body.ok).toBe(false);
      expect(stale.headers.get("Access-Control-Allow-Origin")).toBe("https://apartogether.de");
      expect(stale.headers.get("Cache-Control")).toBe("no-store");
      vi.setSystemTime(new Date(fixedNow.getTime() - 2 * MINUTE));
      expect((await api("GET", "/api/health?strict=1")).status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it("only strict=1 switches strict mode on", async () => {
    await setHeartbeat(new Date(Date.now() - 100 * HOUR));
    expect((await api("GET", "/api/health?strict=0")).status).toBe(200);
    expect((await api("GET", "/api/health?strict=1")).status).toBe(503);
  });

  it("does not expose the error text or any calendar data", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { writeKey, readKey } = await newCalendar();
    const failing = { name: "countdown", run: async () => { throw new Error(`secret ${writeKey}`); } };
    await expect(runScheduled(env, { now: new Date() }, [failing])).rejects.toThrow();
    const res = await api("GET", "/api/health?strict=1");
    expect(res.status).toBe(503);
    const text = JSON.stringify(res.body);
    expect(text).not.toContain(writeKey);
    expect(text).not.toContain(readKey);
    expect(text).not.toMatch(/secret|error|countdown/i);
    expect((await meta())["cron.lastError"]).not.toContain(writeKey);
  });

  it("degrades instead of failing when the meta table can't be read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = { ...env, DB: { prepare() { throw new Error("no such table: meta"); } } };
    expect(await healthStatus(broken, { strict: false })).toEqual({ status: 200, body: { ok: true, cron: null } });
    expect(await healthStatus(broken, { strict: true })).toEqual({ status: 503, body: { ok: false, cron: null } });
  });
});
