import { env } from "cloudflare:workers";
import { createScheduledController } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.js";
import {
  buildCountdownNotification,
  berlinDateKey,
  daysBetweenDateKeys,
  runCountdown,
  sendWebPush,
} from "../src/push.js";
import { api, newCalendar } from "./helpers.js";

afterEach(() => vi.restoreAllMocks());

// A real subscription needs real key material for the payload encryption.
async function makeSubscription(name = "a") {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return {
    endpoint: `https://push.example/${name}`,
    keys: { p256dh: b64url(raw), auth: b64url(crypto.getRandomValues(new Uint8Array(16))) },
  };
}

// German: these tests assert the texts as the server has always sent them.
async function subscribe(key, subscription, lang = "de") {
  return api("POST", "/api/push/subscribe", { key, body: { subscription, lang } });
}

async function setHandovers(writeKey, handovers) {
  return api("POST", "/api/handovers", { key: writeKey, body: { handovers } });
}

const fixedNow = new Date("2026-05-10T10:00:00Z"); // 12:00 in Berlin, 2026-05-10

describe("countdown text", () => {
  const next = (date, extra = {}) => [{ date, toOwnerName: "Mama", ...extra }];

  it("says 'today' on the day of the handover and clears the badge", () => {
    expect(buildCountdownNotification(next("2026-05-10"), "2026-05-10", "de")).toEqual({
      title: "Übergabe",
      body: "Heute übernimmt Mama",
      badge: null,
    });
  });

  it("says 'tomorrow', including the note when there is one", () => {
    expect(buildCountdownNotification(next("2026-05-11"), "2026-05-10", "de").body).toBe("Morgen übernimmt Mama");
    expect(buildCountdownNotification(next("2026-05-11", { note: "Tasche" }), "2026-05-10", "de")).toEqual({
      title: "Übergabe",
      body: 'Morgen übernimmt Mama — "Tasche"',
      badge: 1,
    });
  });

  it("counts days further out and uses the days as the badge", () => {
    expect(buildCountdownNotification(next("2026-05-14"), "2026-05-10", "de")).toEqual({
      title: "Wechsel-Countdown",
      body: "Noch 4 Tage, dann übernimmt Mama",
      badge: 4,
    });
  });

  it("skips handovers in the past", () => {
    const list = [...next("2026-05-01"), { date: "2026-05-12", toOwnerName: "Papa" }];
    expect(buildCountdownNotification(list, "2026-05-10", "de").body).toBe("Noch 2 Tage, dann übernimmt Papa");
  });

  it("clears the badge when no handover is in sight", () => {
    expect(buildCountdownNotification([], "2026-05-10", "de")).toEqual({
      title: "Apartogether",
      body: "Kein Wechsel in Sicht",
      badge: null,
    });
  });
});

describe("date helpers", () => {
  it("uses the Berlin calendar day, not UTC", () => {
    expect(berlinDateKey(new Date("2026-01-15T23:30:00Z"))).toBe("2026-01-16");
    expect(berlinDateKey(new Date("2026-07-15T21:59:00Z"))).toBe("2026-07-15");
    expect(berlinDateKey(new Date("2026-07-15T22:00:00Z"))).toBe("2026-07-16");
  });

  it("counts whole days across a daylight-saving change", () => {
    expect(daysBetweenDateKeys("2026-03-28", "2026-03-30")).toBe(2);
    expect(daysBetweenDateKeys("2026-10-24", "2026-10-26")).toBe(2);
    expect(daysBetweenDateKeys("2026-05-10", "2026-05-10")).toBe(0);
    expect(daysBetweenDateKeys("2026-05-10", "2026-05-09")).toBe(-1);
  });
});

describe("push subscriptions API", () => {
  it("is available to read-only keys too (the children's phones)", async () => {
    const { readKey } = await newCalendar();
    const res = await subscribe(readKey, await makeSubscription());
    expect(res.status).toBe(200);
    expect(res.body.id).toMatch(/^[0-9a-f]{32}$/);
  });

  it("requires a valid key and a valid subscription", async () => {
    const { writeKey } = await newCalendar();
    expect((await api("POST", "/api/push/subscribe", { body: { subscription: {} } })).status).toBe(401);
    const bad = await subscribe(writeKey, { endpoint: "http://insecure", keys: {} });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe("invalid_subscription");
  });

  it("is idempotent for the same device", async () => {
    const { writeKey } = await newCalendar();
    const sub = await makeSubscription();
    const first = await subscribe(writeKey, sub);
    const second = await subscribe(writeKey, sub);
    expect(second.body.id).toBe(first.body.id);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM push_subscriptions").first()).n).toBe(1);
  });

  it("re-subscribing keeps the already-notified slot on the same calendar", async () => {
    const { writeKey } = await newCalendar();
    const sub = await makeSubscription();
    const { body } = await subscribe(writeKey, sub);
    await env.DB.prepare("UPDATE push_subscriptions SET last_notified_slot = 'slot-1' WHERE id = ?1").bind(body.id).run();
    await subscribe(writeKey, sub);
    const row = await env.DB.prepare("SELECT last_notified_slot FROM push_subscriptions").first();
    expect(row.last_notified_slot).toBe("slot-1");
  });

  it("re-points a device that joins another calendar instead of subscribing it twice", async () => {
    const a = await newCalendar();
    const b = await newCalendar();
    const sub = await makeSubscription();
    const { body } = await subscribe(a.writeKey, sub);
    await env.DB.prepare("UPDATE push_subscriptions SET last_notified_slot = 'slot-1' WHERE id = ?1").bind(body.id).run();
    await subscribe(b.readKey, sub);
    const rows = (await env.DB.prepare("SELECT calendar_id, last_notified_slot FROM push_subscriptions").all()).results;
    expect(rows).toHaveLength(1);
    expect(rows[0].last_notified_slot).toBeNull();
    const calendarB = await env.DB.prepare("SELECT id FROM calendars WHERE read_hash = (SELECT read_hash FROM calendars ORDER BY id DESC LIMIT 1)").first();
    expect(rows[0].calendar_id).toBe(calendarB.id);
  });

  it("unsubscribes only within the caller's own calendar", async () => {
    const a = await newCalendar();
    const b = await newCalendar();
    const { body } = await subscribe(a.readKey, await makeSubscription());
    await api("POST", "/api/push/unsubscribe", { key: b.writeKey, body: { id: body.id } });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM push_subscriptions").first()).n).toBe(1);
    const res = await api("POST", "/api/push/unsubscribe", { key: a.readKey, body: { id: body.id } });
    expect(res.status).toBe(200);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM push_subscriptions").first()).n).toBe(0);
  });

  it("rejects an unsubscribe without an id", async () => {
    const { writeKey } = await newCalendar();
    expect((await api("POST", "/api/push/unsubscribe", { key: writeKey, body: {} })).body.error).toBe("invalid_id");
  });
});

describe("handover sync", () => {
  it("stores sanitized handovers for the calendar", async () => {
    const { writeKey } = await newCalendar();
    const res = await setHandovers(writeKey, [
      { date: "2026-05-12", toOwnerName: " Mama " },
      { date: "garbage", toOwnerName: "x" },
    ]);
    expect(res.status).toBe(200);
    const row = await env.DB.prepare("SELECT handovers, handovers_synced_at FROM calendars").first();
    expect(JSON.parse(row.handovers)).toEqual([{ date: "2026-05-12", toOwnerName: "Mama" }]);
    expect(row.handovers_synced_at).toBeTruthy();
  });
});

describe("runCountdown", () => {
  it("notifies every subscription of a calendar, including read-only devices, once per slot", async () => {
    const { writeKey, readKey } = await newCalendar();
    await setHandovers(writeKey, [{ date: "2026-05-12", toOwnerName: "Mama" }]);
    await subscribe(writeKey, await makeSubscription("parent"));
    await subscribe(readKey, await makeSubscription("child"));
    const send = vi.fn().mockResolvedValue("sent");

    const first = await runCountdown(env, { now: fixedNow, slot: "s1", send });
    expect(first).toMatchObject({ sent: 2, failed: 0, gone: 0, expired: 0, deferred: 0 });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0][2]).toEqual({
      title: "Wechsel-Countdown",
      body: "Noch 2 Tage, dann übernimmt Mama",
      badge: 2,
    });

    const again = await runCountdown(env, { now: fixedNow, slot: "s1", send });
    expect(again).toMatchObject({ sent: 0, failed: 0, gone: 0, expired: 0, deferred: 0 });
    expect(send).toHaveBeenCalledTimes(2);

    const nextSlot = await runCountdown(env, { now: fixedNow, slot: "s2", send });
    expect(nextSlot.sent).toBe(2);
  });

  it("defaults the slot to the Berlin day", async () => {
    const { writeKey } = await newCalendar();
    await subscribe(writeKey, await makeSubscription());
    const send = vi.fn().mockResolvedValue("sent");
    await runCountdown(env, { now: fixedNow, send });
    const row = await env.DB.prepare("SELECT last_notified_slot FROM push_subscriptions").first();
    expect(row.last_notified_slot).toBe("2026-05-10");
  });

  it("removes a subscription the push service reports as gone", async () => {
    const { writeKey } = await newCalendar();
    await subscribe(writeKey, await makeSubscription());
    const summary = await runCountdown(env, { now: fixedNow, slot: "s1", send: async () => "gone" });
    expect(summary).toMatchObject({ sent: 0, failed: 0, gone: 1, expired: 0, deferred: 0 });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM push_subscriptions").first()).n).toBe(0);
  });

  it("retries a failed send at the next slot and does not mark it notified", async () => {
    const { writeKey } = await newCalendar();
    await subscribe(writeKey, await makeSubscription());
    const summary = await runCountdown(env, { now: fixedNow, slot: "s1", send: async () => "failed" });
    expect(summary).toMatchObject({ sent: 0, failed: 1, gone: 0, expired: 0, deferred: 0 });
    const row = await env.DB.prepare("SELECT last_notified_slot FROM push_subscriptions").first();
    expect(row.last_notified_slot).toBeNull();
  });

  it("skips calendars whose handover data is stale and drops long-abandoned ones", async () => {
    const stale = await newCalendar();
    const abandoned = await newCalendar();
    await subscribe(stale.writeKey, await makeSubscription("stale"));
    await subscribe(abandoned.writeKey, await makeSubscription("abandoned"));
    const daysAgo = (n) => new Date(fixedNow.getTime() - n * 86400000).toISOString();
    await env.DB.prepare("UPDATE calendars SET handovers_synced_at = ?1 WHERE id = (SELECT MIN(id) FROM calendars)")
      .bind(daysAgo(20))
      .run();
    await env.DB.prepare("UPDATE calendars SET handovers_synced_at = ?1 WHERE id = (SELECT MAX(id) FROM calendars)")
      .bind(daysAgo(90))
      .run();
    const send = vi.fn().mockResolvedValue("sent");
    const summary = await runCountdown(env, { now: fixedNow, slot: "s1", send });
    expect(send).not.toHaveBeenCalled();
    // Stale: not due (kept); abandoned: deleted.
    expect(summary).toMatchObject({ sent: 0, failed: 0, gone: 0, expired: 1, deferred: 0 });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM push_subscriptions").first()).n).toBe(1);
  });

  it("falls back to the creation date when handovers were never synced", async () => {
    const { writeKey } = await newCalendar();
    await subscribe(writeKey, await makeSubscription());
    const send = vi.fn().mockResolvedValue("sent");
    const summary = await runCountdown(env, { now: new Date(), slot: "s1", send });
    expect(summary.sent).toBe(1);
    expect(send.mock.calls[0][2].body).toBe("Kein Wechsel in Sicht");
  });

  it("does nothing without subscriptions", async () => {
    await newCalendar();
    const send = vi.fn();
    expect(await runCountdown(env, { now: fixedNow, send })).toMatchObject({
      sent: 0,
      failed: 0,
      gone: 0,
      expired: 0,
      deferred: 0,
    });
    expect(send).not.toHaveBeenCalled();
  });
  it("sends at most `limit` per run and leaves the rest due for the next run of the slot", async () => {
    const { writeKey } = await newCalendar();
    for (const name of ["a", "b", "c"]) await subscribe(writeKey, await makeSubscription(name));
    const send = vi.fn().mockResolvedValue("sent");
    expect(await runCountdown(env, { now: fixedNow, slot: "s1", send, limit: 2 })).toMatchObject({ sent: 2, deferred: 1 });
    expect(await runCountdown(env, { now: fixedNow, slot: "s1", send, limit: 2 })).toMatchObject({ sent: 1, deferred: 0 });
    expect(await runCountdown(env, { now: fixedNow, slot: "s1", send, limit: 2 })).toMatchObject({ sent: 0, deferred: 0 });
    const endpoints = send.mock.calls.map(([, sub]) => sub.endpoint);
    expect(new Set(endpoints).size).toBe(3);
  });

  it("serves the longest-waiting first: never notified, then the oldest slot", async () => {
    const { writeKey } = await newCalendar();
    for (const name of ["recent", "old", "never"]) await subscribe(writeKey, await makeSubscription(name));
    const setSlot = (name, slot) =>
      env.DB.prepare("UPDATE push_subscriptions SET last_notified_slot = ?2 WHERE subscription LIKE ?1")
        .bind(`%push.example/${name}"%`, slot)
        .run();
    await setSlot("recent", "2026-05-09:12");
    await setSlot("old", "2026-05-08:00");
    const send = vi.fn().mockResolvedValue("sent");
    for (let i = 0; i < 3; i++) await runCountdown(env, { now: fixedNow, slot: "2026-05-10:12", send, limit: 1 });
    expect(send.mock.calls.map(([, sub]) => sub.endpoint.split("/").pop())).toEqual(["never", "old", "recent"]);
  });
});

describe("sendWebPush", () => {
  it("encrypts, signs and posts to the subscription endpoint", async () => {
    const sub = await makeSubscription("send");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 201 }));
    const result = await sendWebPush(env, sub, { title: "t", body: "b", badge: 3 });
    expect(result).toBe("sent");
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe(sub.endpoint);
    expect(init.method.toUpperCase()).toBe("POST");
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toMatch(/^vapid /);
    expect(headers.get("ttl")).toBe(String(60 * 60 * 24));
  });

  it.each([404, 410])("reports status %i as gone", async (status) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status }));
    expect(await sendWebPush(env, await makeSubscription(), { title: "t" })).toBe("gone");
  });

  it("reports other error statuses and network errors as failed", async () => {
    const sub = await makeSubscription();
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(null, { status: 500 }));
    expect(await sendWebPush(env, sub, { title: "t" })).toBe("failed");
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new Error("offline"));
    expect(await sendWebPush(env, sub, { title: "t" })).toBe("failed");
  });

  it("reports unusable key material as failed instead of throwing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = { endpoint: "https://push.example/x", keys: { p256dh: "!!", auth: "!!" } };
    expect(await sendWebPush(env, broken, { title: "t" })).toBe("failed");
  });
});

describe("scheduled handler", () => {
  it("sends the countdown at 12:00 and 00:00 Berlin time, one slot each, and nothing in between", async () => {
    const { writeKey } = await newCalendar();
    await subscribe(writeKey, await makeSubscription());
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 201 }));
    const at = (iso) => worker.scheduled(createScheduledController({ scheduledTime: Date.parse(iso), cron: "0 * * * *" }), env);
    const slot = async () => (await env.DB.prepare("SELECT last_notified_slot FROM push_subscriptions").first()).last_notified_slot;

    await at("2026-05-10T10:00:00Z"); // 12:00 CEST
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await slot()).toBe("2026-05-10:12");
    await at("2026-05-10T11:00:00Z"); // 13:00: the slot is done
    await at("2026-05-10T21:00:00Z"); // 23:00
    expect(fetch).toHaveBeenCalledTimes(1);
    // The midnight run is not swallowed as "already notified today".
    await at("2026-05-10T22:00:00Z"); // 00:00 on 2026-05-11
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(await slot()).toBe("2026-05-11:00");
  });

  it("cleans up expired calendars once a day, at 03:00 Berlin time", async () => {
    await newCalendar();
    const longAgo = new Date(fixedNow.getTime() - 500 * 86400000).toISOString();
    await env.DB.prepare("UPDATE calendars SET last_active_at = ?1").bind(longAgo).run();
    const count = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM calendars").first()).n;
    await worker.scheduled(createScheduledController({ scheduledTime: fixedNow.getTime(), cron: "0 * * * *" }), env);
    expect(await count()).toBe(1);
    await worker.scheduled(createScheduledController({ scheduledTime: Date.parse("2026-05-11T01:00:00Z"), cron: "0 * * * *" }), env);
    expect(await count()).toBe(0);
  });

  it("falls back to the current time when the event has no scheduled time", async () => {
    await newCalendar();
    await worker.scheduled({ cron: "0 * * * *" }, env);
  });
});
