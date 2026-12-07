import { buildPushPayload } from "@block65/webcrypto-web-push";
import { logError } from "./log.js";
import { pushMessage } from "./push-messages.js";

export const SYNC_STALE_DAYS = 14;
export const SYNC_EXPIRE_DAYS = 60;

export function berlinDateKey(now) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Berlin",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const byType = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${byType.year}-${byType.month}-${byType.day}`;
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
 * Sends the countdown notification to every subscription whose calendar has
 * fresh handover data and that wasn't already notified for `slot`.
 * `send` is injectable so the cron logic is testable without a push service.
 */
export async function runCountdown(env, { now = new Date(), slot, send = sendWebPush } = {}) {
  const today = berlinDateKey(now);
  const effectiveSlot = slot ?? today;
  const { results } = await env.DB.prepare(
    `SELECT s.id, s.calendar_id, s.subscription, s.last_notified_slot, s.lang, c.handovers, c.handovers_synced_at, c.created_at
     FROM push_subscriptions s JOIN calendars c ON c.id = s.calendar_id`
  ).all();

  const summary = { sent: 0, skipped: 0, removed: 0 };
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
  for (const row of results) {
    const reference = new Date(row.handovers_synced_at ?? row.created_at).getTime();
    const ageDays = (now.getTime() - reference) / 86400000;
    if (ageDays > SYNC_EXPIRE_DAYS) {
      gone.push(row.id);
      continue;
    }
    if (ageDays > SYNC_STALE_DAYS || row.last_notified_slot === effectiveSlot) {
      summary.skipped++;
      continue;
    }
    const outcome = await send(env, JSON.parse(row.subscription), notificationFor(row));
    if (outcome === "sent") {
      notified.push(row.id);
      summary.sent++;
    } else if (outcome === "gone") {
      gone.push(row.id);
    } else {
      summary.skipped++;
    }
  }

  const statements = [
    ...notified.map((id) =>
      env.DB.prepare("UPDATE push_subscriptions SET last_notified_slot = ?2 WHERE id = ?1").bind(id, effectiveSlot)
    ),
    ...gone.map((id) => env.DB.prepare("DELETE FROM push_subscriptions WHERE id = ?1").bind(id)),
  ];
  if (statements.length) await env.DB.batch(statements);
  summary.removed = gone.length;
  return summary;
}
