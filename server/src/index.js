import {
  MAX_CHANGES_PER_REQUEST,
  applyChanges,
  authenticate,
  createCalendar,
  deleteExpiredCalendars,
  listChanges,
  rotateKey,
  setHandovers,
} from "./calendars.js";
import { runCountdown } from "./push.js";
import { isValidSubscription, normalizeItemValue, normalizeLang, sanitizeHandovers } from "./validate.js";
import { isWellFormedKey, json, sha256Hex } from "./util.js";

const MAX_BODY_BYTES = 256 * 1024;

function corsHeaders(env, request) {
  const origin = request.headers.get("Origin");
  const allowed = (env.CLIENT_ORIGINS ?? "").split(",").map((o) => o.trim());
  const headers = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
  if (origin && allowed.includes(origin)) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}

class HttpError extends Error {
  constructor(status, code, extra) {
    super(code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

async function readJsonBody(request) {
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) throw new HttpError(413, "body_too_large");
  try {
    const body = JSON.parse(text);
    if (body === null || typeof body !== "object" || Array.isArray(body)) throw new Error("not an object");
    return body;
  } catch {
    throw new HttpError(400, "invalid_json");
  }
}

async function requireCalendar(env, request, { write = false } = {}) {
  const match = /^Bearer (\S+)$/.exec(request.headers.get("Authorization") ?? "");
  // Malformed keys can't exist, so skip the database round trip for them.
  if (!match || !isWellFormedKey(match[1])) throw new HttpError(401, "unauthorized");
  const calendar = await authenticate(env, match[1]);
  if (!calendar) throw new HttpError(401, "unauthorized");
  if (write && calendar.role !== "write") throw new HttpError(403, "read_only");
  return calendar;
}

async function handleCreateCalendar(env) {
  return { status: 201, body: await createCalendar(env) };
}

async function handleGetChanges(env, request, url) {
  const calendar = await requireCalendar(env, request);
  const sinceParam = url.searchParams.get("since") ?? "0";
  if (!/^\d{1,15}$/.test(sinceParam)) throw new HttpError(400, "invalid_since");
  const { rev, items } = await listChanges(env, calendar.id, Number(sinceParam));
  return { status: 200, body: { role: calendar.role, rev, items } };
}

function parseChanges(body) {
  if (!Array.isArray(body.changes) || body.changes.length === 0) throw new HttpError(400, "invalid_changes");
  if (body.changes.length > MAX_CHANGES_PER_REQUEST) throw new HttpError(413, "too_many_changes");
  const seen = new Set();
  return body.changes.map((change, index) => {
    const value = normalizeItemValue(change?.key, change?.value ?? null);
    const baseRev = change?.baseRev ?? 0;
    if (value === undefined || !Number.isSafeInteger(baseRev) || baseRev < 0 || seen.has(change.key)) {
      throw new HttpError(400, "invalid_change", { index });
    }
    seen.add(change.key);
    return { key: change.key, value, baseRev };
  });
}

async function handlePostChanges(env, request) {
  const calendar = await requireCalendar(env, request, { write: true });
  const body = await readJsonBody(request);
  const changes = parseChanges(body);
  const result = await applyChanges(env, calendar.id, changes, body.force === true);
  if (result.error) throw new HttpError(413, result.error);
  return { status: 200, body: result };
}

async function handleRotateKey(env, request) {
  const calendar = await requireCalendar(env, request, { write: true });
  const body = await readJsonBody(request);
  if (body.which !== "read" && body.which !== "write") throw new HttpError(400, "invalid_which");
  const key = await rotateKey(env, calendar.id, body.which);
  return { status: 200, body: body.which === "read" ? { readKey: key } : { writeKey: key } };
}

async function handlePostHandovers(env, request) {
  const calendar = await requireCalendar(env, request, { write: true });
  const body = await readJsonBody(request);
  await setHandovers(env, calendar.id, sanitizeHandovers(body.handovers));
  return { status: 200, body: { ok: true } };
}

// The id is derived from the endpoint, so re-subscribing the same device is
// idempotent -- and a device that moves to another calendar is re-pointed
// instead of ending up subscribed to both.
// `lang` (optional) is the app language for the notification texts. Missing
// or unsupported, it doesn't fail the subscription (a newer client may know
// more languages): a new subscription gets English, an existing one keeps
// its language.
async function handleSubscribePush(env, request) {
  const calendar = await requireCalendar(env, request);
  const body = await readJsonBody(request);
  if (!isValidSubscription(body.subscription)) throw new HttpError(400, "invalid_subscription");
  const id = (await sha256Hex(body.subscription.endpoint)).slice(0, 32);
  await env.DB.prepare(
    `INSERT INTO push_subscriptions (id, calendar_id, subscription, created_at, lang)
     VALUES (?1, ?2, ?3, ?4, COALESCE(?5, 'en'))
     ON CONFLICT (id) DO UPDATE SET calendar_id = excluded.calendar_id, subscription = excluded.subscription,
       lang = COALESCE(?5, push_subscriptions.lang),
       last_notified_slot = CASE WHEN push_subscriptions.calendar_id = excluded.calendar_id
                                 THEN push_subscriptions.last_notified_slot END`
  )
    .bind(id, calendar.id, JSON.stringify(body.subscription), new Date().toISOString(), normalizeLang(body.lang))
    .run();
  return { status: 200, body: { id } };
}

// Lets a device switch its notification language without re-subscribing.
// Scoped to the caller's calendar like unsubscribe; an id that isn't one of
// its subscriptions is a 404 either way, so other calendars' ids don't leak.
async function handlePushLanguage(env, request) {
  const calendar = await requireCalendar(env, request);
  const body = await readJsonBody(request);
  if (typeof body.id !== "string" || !body.id) throw new HttpError(400, "invalid_id");
  const lang = normalizeLang(body.lang);
  if (!lang) throw new HttpError(400, "invalid_lang");
  const { meta } = await env.DB.prepare("UPDATE push_subscriptions SET lang = ?3 WHERE id = ?1 AND calendar_id = ?2")
    .bind(body.id, calendar.id, lang)
    .run();
  if (!meta.changes) throw new HttpError(404, "unknown_subscription");
  return { status: 200, body: { ok: true } };
}

async function handleUnsubscribePush(env, request) {
  const calendar = await requireCalendar(env, request);
  const body = await readJsonBody(request);
  if (typeof body.id !== "string" || !body.id) throw new HttpError(400, "invalid_id");
  // Scoped to the caller's calendar so one calendar's key can't remove
  // another's subscriptions.
  await env.DB.prepare("DELETE FROM push_subscriptions WHERE id = ?1 AND calendar_id = ?2")
    .bind(body.id, calendar.id)
    .run();
  return { status: 200, body: { ok: true } };
}

const ROUTES = {
  "POST /api/calendars": (env) => handleCreateCalendar(env),
  "GET /api/changes": handleGetChanges,
  "POST /api/changes": handlePostChanges,
  "POST /api/keys/rotate": handleRotateKey,
  "POST /api/handovers": handlePostHandovers,
  "POST /api/push/subscribe": handleSubscribePush,
  "POST /api/push/unsubscribe": handleUnsubscribePush,
  "POST /api/push/language": handlePushLanguage,
  "GET /api/health": () => ({ status: 200, body: { ok: true } }),
};

export default {
  async fetch(request, env) {
    const cors = corsHeaders(env, request);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const url = new URL(request.url);
    const handler = ROUTES[`${request.method} ${url.pathname}`];
    if (!handler) return json({ error: "not_found" }, 404, cors);
    try {
      const { status, body } = await handler(env, request, url);
      return json(body, status, { ...cors, "Cache-Control": "no-store" });
    } catch (err) {
      if (err instanceof HttpError) {
        return json({ error: err.code, ...err.extra }, err.status, cors);
      }
      console.error("unhandled error", err);
      return json({ error: "internal_error" }, 500, cors);
    }
  },

  async scheduled(event, env) {
    // `event.cron` distinguishes the two daily crons so each gets its own
    // notification slot instead of the second one being skipped as
    // "already notified for that date".
    const now = new Date(event.scheduledTime ?? Date.now());
    await runCountdown(env, { now, slot: `${now.toISOString().slice(0, 10)}:${event.cron}` });
    await deleteExpiredCalendars(env, now);
  },
};
