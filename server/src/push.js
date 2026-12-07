import { buildPushPayload } from "@block65/webcrypto-web-push";
import { PUSH_BATCH_MAX } from "./limits.js";
import { logError } from "./log.js";
import { pushMessage } from "./push-messages.js";

export const SYNC_STALE_DAYS = 14;
export const SYNC_EXPIRE_DAYS = 60;

/** `{ dateKey: "YYYY-MM-DD", hour: 0-23 }` of `now` on the Berlin wall clock. */
export function berlinClock(now) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Berlin",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const byType = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return { dateKey: `${byType.year}-${byType.month}-${byType.day}`, hour: Number(byType.hour) };
}

export function berlinDateKey(now) {
  return berlinClock(now).dateKey;
}

// Both sides are plain "YYYY-MM-DD" date keys (no time component), so this
// diffs the underlying UTC-anchored calendar dates rather than two instants
// -- a DST transition between `from` and `to` must not shift the day count.
export function daysBetweenDateKeys(from, to) {
  const a = new Date(`${from}T00:00:00Z`);
  const b = new Date(`${to}T00:00:00Z`);
  return Math.round((b - a) / 86400000);
}

/** The notification for the next handover in `lang` (one of PUSH_LANGUAGES; anything else gets English). */
export function buildCountdownNotification(handovers, today, lang) {
  const next = handovers.find((h) => h.date >= today);
  if (!next) {
    // Nothing synced within the horizon -- clear rather than leave a stale
    // number sitting on the icon from a handover that already happened.
    return { title: "Apartogether", body: pushMessage(lang, "none"), badge: null };
  }
  const daysLeft = daysBetweenDateKeys(today, next.date);
  const params = { name: next.toOwnerName, note: next.note };
  const body =
    daysLeft <= 0
      ? pushMessage(lang, "today", params)
      : daysLeft === 1
        ? pushMessage(lang, next.note ? "tomorrowNote" : "tomorrow", params)
        : pushMessage(lang, "inDays", { ...params, count: daysLeft });
  return {
    title: pushMessage(lang, daysLeft <= 1 ? "titleHandover" : "titleCountdown"),
    body,
    badge: daysLeft > 0 ? daysLeft : null,
  };
}

/**
 * Default transport. Resolves to "sent", "gone" (the push service says the
 * subscription no longer exists) or "failed" (retry at the next slot).
 */
export async function sendWebPush(env, subscription, notification) {
  const vapid = {
    subject: env.VAPID_SUBJECT,
    publicKey: env.VAPID_PUBLIC_KEY,
    privateKey: env.VAPID_PRIVATE_KEY,
  };
  const message = {
    data: JSON.stringify(notification),
    options: { ttl: 60 * 60 * 24 },
  };
  try {
    const payload = await buildPushPayload(message, subscription, vapid);
    const res = await fetch(subscription.endpoint, payload);
    if (res.status === 404 || res.status === 410) return "gone";
    return res.ok ? "sent" : "failed";
  } catch (err) {
    // Never log the error object: it can carry the endpoint URL.
    logError("push send failed", err);
    return "failed";
  }
}

/**
 * Sends the countdown notification for `slot` to at most `limit`
 * subscriptions that are due: not yet notified for `slot`, with handover
 * data fresher than SYNC_STALE_DAYS. Longest-waiting first (never notified,
 * then the oldest slot, then subscription order), so when there are more
 * than `limit`, the ones left over (`deferred`) are next in line for the
 * following run and nobody is starved. Subscriptions of calendars without
 * a sync for SYNC_EXPIRE_DAYS are deleted (`expired`), as are those the push
 * service reports gone. A failed send stays due: it is retried if a later
 * run continues the slot (devices left over), else at the next slot.
 *
 * D1: two batches (each one query against the per-invocation limit), plus
 * one fetch per send. `send` is injectable so this is testable without a
 * push service.
 */
export async function runCountdown(env, { now = new Date(), slot, send = sendWebPush, limit = PUSH_BATCH_MAX } = {}) {
  const startedAt = Date.now();
  const today = berlinDateKey(now);
  const effectiveSlot = slot ?? today;
  const daysAgo = (days) => new Date(now.getTime() - days * 86400000).toISOString();
  const due = `FROM push_subscriptions s JOIN calendars c ON c.id = s.calendar_id
     WHERE s.last_notified_slot IS NOT ?1 AND COALESCE(c.handovers_synced_at, c.created_at) >= ?2`;
  const [expiredResult, countResult, pageResult] = await env.DB.batch([
    env.DB.prepare(
      `DELETE FROM push_subscriptions WHERE calendar_id IN
         (SELECT id FROM calendars WHERE COALESCE(handovers_synced_at, created_at) < ?1)`
    ).bind(daysAgo(SYNC_EXPIRE_DAYS)),
    env.DB.prepare(`SELECT COUNT(*) AS n ${due}`).bind(effectiveSlot, daysAgo(SYNC_STALE_DAYS)),
    env.DB.prepare(
      `SELECT s.id, s.calendar_id, s.subscription, s.lang, c.handovers ${due}
       ORDER BY s.last_notified_slot IS NOT NULL, s.last_notified_slot, s.rowid LIMIT ?3`
    ).bind(effectiveSlot, daysAgo(SYNC_STALE_DAYS), limit),
  ]);
  const rows = pageResult.results;

  const summary = {
    sent: 0,
    failed: 0,
    gone: 0,
    expired: expiredResult.meta.changes ?? 0,
    deferred: countResult.results[0].n - rows.length,
    durationMs: 0,
  };
  const gone = [];
  const notified = [];
  // Many devices share a calendar and a language: build each payload once.
  const notifications = new Map();
  const notificationFor = (row) => {
    const cacheKey = `${row.calendar_id}:${row.lang}`;
    if (!notifications.has(cacheKey)) {
      notifications.set(cacheKey, buildCountdownNotification(JSON.parse(row.handovers), today, row.lang));
    }
    return notifications.get(cacheKey);
  };
  for (const row of rows) {
    const outcome = await send(env, JSON.parse(row.subscription), notificationFor(row));
    if (outcome === "sent") notified.push(row.id);
    else if (outcome === "gone") gone.push(row.id);
    else summary.failed++;
  }
  summary.sent = notified.length;
  summary.gone = gone.length;

  if (notified.length || gone.length) {
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE push_subscriptions SET last_notified_slot = ?2 WHERE id IN (SELECT value FROM json_each(?1))"
      ).bind(JSON.stringify(notified), effectiveSlot),
      env.DB.prepare("DELETE FROM push_subscriptions WHERE id IN (SELECT value FROM json_each(?1))").bind(
        JSON.stringify(gone)
      ),
    ]);
  }
  summary.durationMs = Date.now() - startedAt;
  return summary;
}
