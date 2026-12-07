import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCountdownNotification, runCountdown } from "../src/push.js";
import { PUSH_LANGUAGES, PUSH_MESSAGES } from "../src/push-messages.js";
import { normalizeLang } from "../src/validate.js";
import { api, newCalendar } from "./helpers.js";

afterEach(() => vi.restoreAllMocks());

// The app's 14 UI languages (I18n.languages codes on the client).
const APP_LANGUAGES = ["en", "de", "es", "fr", "it", "pt", "ru", "tr", "id", "ko", "ja", "zh-Hans", "hi", "ar"];

function subscription(name = "a") {
  return { endpoint: `https://push.example/${name}`, keys: { p256dh: "p", auth: "a" } };
}

async function subscribe(key, name, lang) {
  return api("POST", "/api/push/subscribe", {
    key,
    body: { subscription: subscription(name), ...(lang !== undefined ? { lang } : {}) },
  });
}

async function storedLang(id) {
  return (await env.DB.prepare("SELECT lang FROM push_subscriptions WHERE id = ?1").bind(id).first()).lang;
}

const placeholders = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe("migration 0002", () => {
  it("adds push_subscriptions.lang, NOT NULL with default 'de' for pre-existing rows", async () => {
    const { results } = await env.DB.prepare("PRAGMA table_info(push_subscriptions)").all();
    const column = results.find((c) => c.name === "lang");
    expect(column).toBeTruthy();
    expect(column.notnull).toBe(1);
    expect(column.dflt_value).toBe("'de'");
  });

  it("gives a row inserted without lang (as before this migration) German", async () => {
    await newCalendar();
    const { id } = await env.DB.prepare("SELECT id FROM calendars").first();
    await env.DB.prepare(
      "INSERT INTO push_subscriptions (id, calendar_id, subscription, created_at) VALUES ('legacy', ?1, '{}', '2026-01-01')"
    )
      .bind(id)
      .run();
    expect(await storedLang("legacy")).toBe("de");
  });
});

describe("message table", () => {
  it("covers exactly the app's 14 languages", () => {
    expect([...PUSH_LANGUAGES].sort()).toEqual([...APP_LANGUAGES].sort());
  });

  it.each(APP_LANGUAGES)("%s has every message with the same placeholders as English", (lang) => {
    const dict = PUSH_MESSAGES[lang];
    const en = PUSH_MESSAGES.en;
    for (const key of ["titleCountdown", "titleHandover", "none", "today", "tomorrow", "tomorrowNote"]) {
      expect(typeof dict[key], `${lang}.${key}`).toBe("string");
      expect(dict[key].trim(), `${lang}.${key}`).not.toBe("");
      expect(placeholders(dict[key]), `${lang}.${key}`).toEqual(placeholders(en[key]));
    }
  });

  it.each(APP_LANGUAGES)("%s has exactly the plural categories Intl.PluralRules selects", (lang) => {
    const categories = new Intl.PluralRules(lang).resolvedOptions().pluralCategories;
    expect(Object.keys(PUSH_MESSAGES[lang].inDays).sort()).toEqual([...categories].sort());
    for (const [category, text] of Object.entries(PUSH_MESSAGES[lang].inDays)) {
      // A form may spell the number out (Arabic "يومين"), but always names who takes over.
      expect(placeholders(text).filter((p) => p !== "count"), `${lang}.inDays.${category}`).toEqual(["name"]);
    }
  });
});

describe("countdown text per language", () => {
  const next = (date, extra = {}) => [{ date, toOwnerName: "Mama", ...extra }];
  const today = "2026-05-10";

  // Byte-identical to the strings the server sent before it spoke more languages.
  it("German stays exactly as before for every branch", () => {
    expect(buildCountdownNotification([], today, "de")).toEqual({ title: "Apartogether", body: "Kein Wechsel in Sicht", badge: null });
    expect(buildCountdownNotification(next("2026-05-10"), today, "de")).toEqual({ title: "Übergabe", body: "Heute übernimmt Mama", badge: null });
    expect(buildCountdownNotification(next("2026-05-11"), today, "de")).toEqual({ title: "Übergabe", body: "Morgen übernimmt Mama", badge: 1 });
    expect(buildCountdownNotification(next("2026-05-11", { note: "Tasche" }), today, "de")).toEqual({
      title: "Übergabe",
      body: 'Morgen übernimmt Mama — "Tasche"',
      badge: 1,
    });
    expect(buildCountdownNotification(next("2026-05-12"), today, "de")).toEqual({
      title: "Wechsel-Countdown",
      body: "Noch 2 Tage, dann übernimmt Mama",
      badge: 2,
    });
    expect(buildCountdownNotification(next("2026-06-19"), today, "de").body).toBe("Noch 40 Tage, dann übernimmt Mama");
  });

  it("English", () => {
    expect(buildCountdownNotification([], today, "en")).toEqual({ title: "Apartogether", body: "No switch coming up", badge: null });
    expect(buildCountdownNotification(next("2026-05-10"), today, "en")).toEqual({ title: "Handover", body: "Mama takes over today", badge: null });
    expect(buildCountdownNotification(next("2026-05-11"), today, "en").body).toBe("Mama takes over tomorrow");
    expect(buildCountdownNotification(next("2026-05-11", { note: "Bag" }), today, "en").body).toBe('Mama takes over tomorrow — "Bag"');
    expect(buildCountdownNotification(next("2026-05-14"), today, "en")).toEqual({
      title: "Switch countdown",
      body: "Mama takes over in 4 days",
      badge: 4,
    });
  });

  it("Arabic picks the dual, few and many forms", () => {
    const fmt = (n) => new Intl.NumberFormat("ar").format(n);
    expect(buildCountdownNotification(next("2026-05-12"), today, "ar").body).toBe("الانتقال إلى Mama بعد يومين");
    expect(buildCountdownNotification(next("2026-05-13"), today, "ar").body).toBe(`الانتقال إلى Mama بعد ${fmt(3)} أيام`);
    expect(buildCountdownNotification(next("2026-05-21"), today, "ar").body).toBe(`الانتقال إلى Mama بعد ${fmt(11)} يومًا`);
    expect(buildCountdownNotification(next("2026-05-10"), today, "ar").title).toBe("الانتقال");
  });

  it("Russian picks one/few/many", () => {
    expect(buildCountdownNotification(next("2026-05-12"), today, "ru").body).toBe("Смена через 2 дня: Mama");
    expect(buildCountdownNotification(next("2026-05-15"), today, "ru").body).toBe("Смена через 5 дней: Mama");
    expect(buildCountdownNotification(next("2026-05-31"), today, "ru").body).toBe("Смена через 21 день: Mama");
  });

  it("keeps the note and the name verbatim, even if they look like placeholders", () => {
    const body = buildCountdownNotification(next("2026-05-11", { note: "{name} $& {note}", toOwnerName: "{count}" }), today, "fr").body;
    expect(body).toBe("{count} prend le relais demain — « {name} $& {note} »");
  });

  it("falls back to English for an unknown or missing language", () => {
    expect(buildCountdownNotification(next("2026-05-14"), today, "xx").body).toBe("Mama takes over in 4 days");
    expect(buildCountdownNotification(next("2026-05-14"), today).body).toBe("Mama takes over in 4 days");
  });
});

describe("normalizeLang", () => {
  it("accepts exactly the supported codes", () => {
    for (const lang of APP_LANGUAGES) expect(normalizeLang(lang)).toBe(lang);
    for (const bad of [undefined, null, "", "xx", "DE", "zh", "zh-hans", "constructor", "__proto__", 5, ["de"]]) {
      expect(normalizeLang(bad)).toBeNull();
    }
  });
});

describe("subscribe with a language", () => {
  it("stores the language the device sent", async () => {
    const { readKey } = await newCalendar();
    const res = await subscribe(readKey, "a", "ja");
    expect(res.status).toBe(200);
    expect(await storedLang(res.body.id)).toBe("ja");
  });

  it("defaults a new subscription without (or with an unknown) language to English", async () => {
    const { writeKey } = await newCalendar();
    expect(await storedLang((await subscribe(writeKey, "a")).body.id)).toBe("en");
    const unknown = await subscribe(writeKey, "b", "klingon");
    expect(unknown.status).toBe(200);
    expect(await storedLang(unknown.body.id)).toBe("en");
  });

  it("re-subscribing updates the language, but keeps it when none (or an unknown one) is sent", async () => {
    const { writeKey } = await newCalendar();
    const { id } = (await subscribe(writeKey, "a", "fr")).body;
    await subscribe(writeKey, "a", "ar");
    expect(await storedLang(id)).toBe("ar");
    await subscribe(writeKey, "a");
    expect(await storedLang(id)).toBe("ar");
    await subscribe(writeKey, "a", "xx");
    expect(await storedLang(id)).toBe("ar");
  });
});

describe("POST /api/push/language", () => {
  const setLang = (key, body) => api("POST", "/api/push/language", { key, body });

  it("changes the language of the caller's own subscription, also from a read-only key", async () => {
    const { readKey } = await newCalendar();
    const { id } = (await subscribe(readKey, "a", "de")).body;
    const res = await setLang(readKey, { id, lang: "es" });
    expect(res).toMatchObject({ status: 200, body: { ok: true } });
    expect(await storedLang(id)).toBe("es");
  });

  it("requires a valid calendar key", async () => {
    const { writeKey } = await newCalendar();
    const { id } = (await subscribe(writeKey, "a", "de")).body;
    expect((await setLang(undefined, { id, lang: "en" })).status).toBe(401);
    expect((await setLang("x".repeat(43), { id, lang: "en" })).status).toBe(401);
    expect(await storedLang(id)).toBe("de");
  });

  it("can't change another calendar's subscription (404, nothing changes)", async () => {
    const a = await newCalendar();
    const b = await newCalendar();
    const { id } = (await subscribe(a.readKey, "a", "de")).body;
    const res = await setLang(b.writeKey, { id, lang: "en" });
    expect(res).toMatchObject({ status: 404, body: { error: "unknown_subscription" } });
    expect(await storedLang(id)).toBe("de");
  });

  it("answers 404 for an id that doesn't exist", async () => {
    const { writeKey } = await newCalendar();
    expect((await setLang(writeKey, { id: "nope", lang: "en" })).status).toBe(404);
  });

  it("rejects a missing id and an unsupported language", async () => {
    const { writeKey } = await newCalendar();
    const { id } = (await subscribe(writeKey, "a", "de")).body;
    expect((await setLang(writeKey, { lang: "en" })).body).toEqual({ error: "invalid_id" });
    expect((await setLang(writeKey, { id, lang: "xx" })).body).toEqual({ error: "invalid_lang" });
    expect((await setLang(writeKey, { id })).status).toBe(400);
    expect(await storedLang(id)).toBe("de");
  });
});

describe("runCountdown per language", () => {
  const fixedNow = new Date("2026-05-10T10:00:00Z");

  it("sends each subscription its own language and builds each payload once per calendar and language", async () => {
    const one = await newCalendar();
    const two = await newCalendar();
    await api("POST", "/api/handovers", { key: one.writeKey, body: { handovers: [{ date: "2026-05-12", toOwnerName: "Mama" }] } });
    await api("POST", "/api/handovers", { key: two.writeKey, body: { handovers: [{ date: "2026-05-11", toOwnerName: "Papa" }] } });
    await subscribe(one.writeKey, "de-1", "de");
    await subscribe(one.readKey, "de-2", "de");
    await subscribe(one.readKey, "en-1", "en");
    await subscribe(one.readKey, "ar-1", "ar");
    await subscribe(two.readKey, "de-3", "de");
    await env.DB.prepare(
      "INSERT INTO push_subscriptions (id, calendar_id, subscription, created_at) SELECT 'legacy', id, ?1, '2026-05-01' FROM calendars WHERE id = (SELECT MIN(id) FROM calendars)"
    )
      .bind(JSON.stringify(subscription("legacy")))
      .run();
    const send = vi.fn().mockResolvedValue("sent");

    const summary = await runCountdown(env, { now: fixedNow, slot: "s1", send });
    expect(summary).toMatchObject({ sent: 6, failed: 0, gone: 0, expired: 0, deferred: 0 });
    const byEndpoint = Object.fromEntries(send.mock.calls.map(([, sub, n]) => [sub.endpoint.split("/").pop(), n]));
    expect(byEndpoint["de-1"]).toEqual({ title: "Wechsel-Countdown", body: "Noch 2 Tage, dann übernimmt Mama", badge: 2 });
    expect(byEndpoint["de-2"]).toBe(byEndpoint["de-1"]); // same object: built once
    expect(byEndpoint.legacy).toBe(byEndpoint["de-1"]); // pre-migration rows stay German
    expect(byEndpoint["en-1"]).toEqual({ title: "Switch countdown", body: "Mama takes over in 2 days", badge: 2 });
    expect(byEndpoint["ar-1"]).toEqual({ title: "العد التنازلي", body: "الانتقال إلى Mama بعد يومين", badge: 2 });
    expect(byEndpoint["de-3"]).toEqual({ title: "Übergabe", body: "Morgen übernimmt Papa", badge: 1 });
  });

  it("uses the new language at the next run after POST /api/push/language", async () => {
    const { writeKey } = await newCalendar();
    await api("POST", "/api/handovers", { key: writeKey, body: { handovers: [{ date: "2026-05-10", toOwnerName: "Mama" }] } });
    const { id } = (await subscribe(writeKey, "a", "de")).body;
    await api("POST", "/api/push/language", { key: writeKey, body: { id, lang: "it" } });
    const send = vi.fn().mockResolvedValue("sent");
    await runCountdown(env, { now: fixedNow, slot: "s1", send });
    expect(send.mock.calls[0][2]).toEqual({ title: "Cambio", body: "Oggi tocca a Mama", badge: null });
  });
});
