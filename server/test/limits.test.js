// Abuse caps (src/limits.js) and deleting a calendar for good.
import { env } from "cloudflare:workers";
import { createScheduledController } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index.js";
import {
  CALENDAR_CREATIONS_PER_HOUR,
  MAX_BODY_BYTES,
  MAX_PUSH_SUBSCRIPTIONS_PER_CALENDAR,
  MAX_SUBSCRIPTION_FIELD_LENGTH,
  THROTTLE_RETENTION_DAYS,
} from "../src/limits.js";
import { throttleSubject } from "../src/throttle.js";
import { berlinClock, MAINTENANCE_HOUR } from "../src/cron.js";
import { api, day, newCalendar, read, write } from "./helpers.js";

const count = async (table) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first()).n;

function createFrom(ip, extraHeaders = {}) {
  return api("POST", "/api/calendars", { headers: { "CF-Connecting-IP": ip, ...extraHeaders } });
}

function subscription(name) {
  return { endpoint: `https://push.example/${name}`, keys: { p256dh: "p", auth: "a" } };
}

describe("calendar creation throttle (per IP)", () => {
  it(`allows ${CALENDAR_CREATIONS_PER_HOUR} creations per hour from one IP, then answers 429 with Retry-After`, async () => {
    for (let i = 0; i < CALENDAR_CREATIONS_PER_HOUR; i++) {
      expect((await createFrom("203.0.113.7")).status).toBe(201);
    }
    const res = await createFrom("203.0.113.7");
    expect(res.status).toBe(429);
    expect(res.body).toEqual({ error: "too_many_calendars" });
    const retryAfter = Number(res.headers.get("Retry-After"));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(3600);
    // The rejected request created nothing.
    expect(await count("calendars")).toBe(CALENDAR_CREATIONS_PER_HOUR);
  });

  it("counts each IP on its own", async () => {
    for (let i = 0; i < CALENDAR_CREATIONS_PER_HOUR; i++) await createFrom("203.0.113.7");
    expect((await createFrom("203.0.113.7")).status).toBe(429);
    expect((await createFrom("198.51.100.1")).status).toBe(201);
  });

  it("treats all addresses of one IPv6 /64 as one IP (a home network has a whole /64)", async () => {
    for (let i = 0; i < CALENDAR_CREATIONS_PER_HOUR; i++) {
      expect((await createFrom(`2001:db8:1:2::${(i + 1).toString(16)}`)).status).toBe(201);
    }
    expect((await createFrom("2001:db8:1:2:ffff:ffff:ffff:ffff")).status).toBe(429);
    expect((await createFrom("2001:db8:1:3::1")).status).toBe(201);
  });

  it.each([
    ["203.0.113.7", "203.0.113.7"],
    ["2001:0db8:0001:0002:0003:0004:0005:0006", "2001:db8:1:2::/64"],
    ["2001:db8:1:2::", "2001:db8:1:2::/64"],
    ["::1", "0:0:0:0::/64"],
    ["fe80::1:2", "fe80:0:0:0::/64"],
  ])("counts %s as %s", (ip, subject) => {
    expect(throttleSubject(ip)).toBe(subject);
  });

  it("stores neither the IP nor an unsalted hash of it", async () => {
    await createFrom("203.0.113.7");
    const rows = (await env.DB.prepare("SELECT * FROM calendar_creations").all()).results;
    expect(rows).toHaveLength(1);
    const plainHash = await sha256("203.0.113.7");
    expect(JSON.stringify(rows)).not.toContain("203.0.113.7");
    expect(rows[0].ip_hash).not.toBe(plainHash);
    expect(rows[0].ip_hash).toMatch(/^[0-9a-f]{64}$/);
    // One random salt per day.
    const salts = (await env.DB.prepare("SELECT * FROM throttle_salts").all()).results;
    expect(salts).toHaveLength(1);
    expect(salts[0].salt).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("does not throttle a request without a client IP (only Cloudflare's edge sets it; local tests)", async () => {
    for (let i = 0; i <= CALENDAR_CREATIONS_PER_HOUR; i++) {
      expect((await api("POST", "/api/calendars")).status).toBe(201);
    }
    expect(await count("calendar_creations")).toBe(0);
  });

  it("can be raised per environment (the e2e worker creates hundreds of calendars from 127.0.0.1)", async () => {
    const res = await worker.fetch(
      new Request("https://api.test/api/calendars", { method: "POST", headers: { "CF-Connecting-IP": "203.0.113.9" } }),
      { ...env, CALENDAR_CREATE_LIMIT: "1" }
    );
    expect(res.status).toBe(201);
    const second = await worker.fetch(
      new Request("https://api.test/api/calendars", { method: "POST", headers: { "CF-Connecting-IP": "203.0.113.9" } }),
      { ...env, CALENDAR_CREATE_LIMIT: "1" }
    );
    expect(second.status).toBe(429);
  });

  it(`the cron purges throttle rows and salts older than ${THROTTLE_RETENTION_DAYS} days`, async () => {
    await createFrom("203.0.113.7");
    const old = new Date(Date.now() - (THROTTLE_RETENTION_DAYS + 1) * 86400000);
    const oldHour = old.toISOString().slice(0, 13);
    const oldDay = old.toISOString().slice(0, 10);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO calendar_creations (ip_hash, hour, count) VALUES ('x', ?1, 3)").bind(oldHour),
      env.DB.prepare("INSERT INTO throttle_salts (day, salt) VALUES (?1, 'old')").bind(oldDay),
    ]);
    // The clean-up runs once a day, at MAINTENANCE_HOUR Berlin time: the last one before now.
    let at = Math.floor(Date.now() / 3600000) * 3600000;
    while (berlinClock(new Date(at)).hour !== MAINTENANCE_HOUR) at -= 3600000;
    await worker.scheduled(createScheduledController({ scheduledTime: at, cron: "0 * * * *" }), env);
    expect(await count("calendar_creations")).toBe(1);
    expect(await count("throttle_salts")).toBe(1);
    expect((await env.DB.prepare("SELECT hour FROM calendar_creations").first()).hour).not.toBe(oldHour);
  });
});

describe("request body size", () => {
  it("rejects a body over the limit by its Content-Length before reading it", async () => {
    const { writeKey } = await newCalendar();
    const res = await api("POST", "/api/changes", {
      key: writeKey,
      body: { changes: [day("2026-05-01", { o: "p1" })] },
      headers: { "Content-Length": String(MAX_BODY_BYTES + 1) },
    });
    expect(res.status).toBe(413);
    expect(res.body).toEqual({ error: "body_too_large" });
  });

  it("measures bytes, not characters (multi-byte text can't slip past the limit)", async () => {
    const { writeKey } = await newCalendar();
    // ~ MAX/2 characters, but 3 bytes each in UTF-8.
    const body = JSON.stringify({ pad: "€".repeat(Math.ceil(MAX_BODY_BYTES / 2)) });
    expect(body.length).toBeLessThan(MAX_BODY_BYTES);
    const res = await api("POST", "/api/handovers", { key: writeKey, body });
    expect(res.status).toBe(413);
    expect(res.body.error).toBe("body_too_large");
  });

  it("accepts a body right at the limit", async () => {
    const { writeKey } = await newCalendar();
    const skeleton = JSON.stringify({ handovers: [], pad: "" });
    const body = JSON.stringify({ handovers: [], pad: "x".repeat(MAX_BODY_BYTES - skeleton.length) });
    expect(new TextEncoder().encode(body).length).toBe(MAX_BODY_BYTES);
    expect((await api("POST", "/api/handovers", { key: writeKey, body })).status).toBe(200);
  });
});

describe("push subscriptions per calendar", () => {
  it(`allows ${MAX_PUSH_SUBSCRIPTIONS_PER_CALENDAR} devices, then answers 413`, async () => {
    const { writeKey, readKey } = await newCalendar();
    for (let i = 0; i < MAX_PUSH_SUBSCRIPTIONS_PER_CALENDAR; i++) {
      const key = i % 2 ? readKey : writeKey;
      expect((await api("POST", "/api/push/subscribe", { key, body: { subscription: subscription(i) } })).status).toBe(200);
    }
    const res = await api("POST", "/api/push/subscribe", { key: writeKey, body: { subscription: subscription("extra") } });
    expect(res.status).toBe(413);
    expect(res.body).toEqual({ error: "too_many_subscriptions" });
    expect(await count("push_subscriptions")).toBe(MAX_PUSH_SUBSCRIPTIONS_PER_CALENDAR);
  });

  it("a device that is already subscribed can always re-subscribe (idempotent), even when full", async () => {
    const { writeKey } = await newCalendar();
    for (let i = 0; i < MAX_PUSH_SUBSCRIPTIONS_PER_CALENDAR; i++) {
      await api("POST", "/api/push/subscribe", { key: writeKey, body: { subscription: subscription(i) } });
    }
    const again = await api("POST", "/api/push/subscribe", { key: writeKey, body: { subscription: subscription(3) } });
    expect(again.status).toBe(200);
  });

  it("the cap is per calendar", async () => {
    const a = await newCalendar();
    const b = await newCalendar();
    for (let i = 0; i < MAX_PUSH_SUBSCRIPTIONS_PER_CALENDAR; i++) {
      await api("POST", "/api/push/subscribe", { key: a.writeKey, body: { subscription: subscription(i) } });
    }
    const res = await api("POST", "/api/push/subscribe", { key: b.writeKey, body: { subscription: subscription("b") } });
    expect(res.status).toBe(200);
  });

  it("stores only the endpoint and keys, not whatever else the body carries", async () => {
    const { writeKey } = await newCalendar();
    const sub = { ...subscription("a"), expirationTime: null, pad: "x".repeat(1000), keys: { p256dh: "p", auth: "a", junk: 1 } };
    expect((await api("POST", "/api/push/subscribe", { key: writeKey, body: { subscription: sub } })).status).toBe(200);
    const row = await env.DB.prepare("SELECT subscription FROM push_subscriptions").first();
    expect(JSON.parse(row.subscription)).toEqual({ endpoint: "https://push.example/a", keys: { p256dh: "p", auth: "a" } });
  });

  it("rejects oversized subscription fields", async () => {
    const { writeKey } = await newCalendar();
    const long = "x".repeat(MAX_SUBSCRIPTION_FIELD_LENGTH);
    for (const sub of [
      { endpoint: `https://push.example/${long}`, keys: { p256dh: "p", auth: "a" } },
      { endpoint: "https://push.example/a", keys: { p256dh: long + "x", auth: "a" } },
      { endpoint: "https://push.example/a", keys: { p256dh: "p", auth: long + "x" } },
    ]) {
      const res = await api("POST", "/api/push/subscribe", { key: writeKey, body: { subscription: sub } });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("invalid_subscription");
    }
  });
});

describe("deleting a calendar", () => {
  it("removes the calendar with its items and push subscriptions; both keys stop working", async () => {
    const { writeKey, readKey } = await newCalendar();
    const other = await newCalendar();
    await write(writeKey, [day("2026-05-01", { o: "p1" }), day("2026-05-02", { o: "p2", n: "Arzt" })]);
    await write(other.writeKey, [day("2026-05-01", { o: "p2" })]);
    await api("POST", "/api/push/subscribe", { key: readKey, body: { subscription: subscription("kid") } });
    await api("POST", "/api/push/subscribe", { key: other.readKey, body: { subscription: subscription("other") } });
    await api("POST", "/api/handovers", { key: writeKey, body: { handovers: [{ date: "2026-05-03", toOwnerName: "Mama" }] } });

    const res = await api("POST", "/api/calendar/delete", { key: writeKey });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });

    expect((await read(writeKey)).status).toBe(401);
    expect((await read(readKey)).status).toBe(401);
    expect(await count("calendars")).toBe(1);
    expect(await count("items")).toBe(1);
    expect(await count("push_subscriptions")).toBe(1);
    // The other calendar is untouched.
    expect((await read(other.writeKey)).body.items).toHaveLength(1);
  });

  it("relies on D1 enforcing ON DELETE CASCADE (foreign keys are on)", async () => {
    expect((await env.DB.prepare("PRAGMA foreign_keys").first()).foreign_keys).toBe(1);
  });

  it("needs the write key: read-only 403, unknown 401, and nothing is deleted", async () => {
    const { writeKey, readKey } = await newCalendar();
    await write(writeKey, [day("2026-05-01", { o: "p1" })]);
    const ro = await api("POST", "/api/calendar/delete", { key: readKey });
    expect(ro.status).toBe(403);
    expect(ro.body).toEqual({ error: "read_only" });
    expect((await api("POST", "/api/calendar/delete")).status).toBe(401);
    expect((await api("POST", "/api/calendar/delete", { key: "A".repeat(43) })).status).toBe(401);
    expect((await read(writeKey)).body.items).toHaveLength(1);
  });

  it("is not idempotent by accident: a second delete with the same key is 401", async () => {
    const { writeKey } = await newCalendar();
    expect((await api("POST", "/api/calendar/delete", { key: writeKey })).status).toBe(200);
    expect((await api("POST", "/api/calendar/delete", { key: writeKey })).status).toBe(401);
  });
});

async function sha256(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
