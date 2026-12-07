import {
  applyChanges,
  authenticate,
  createCalendar,
  deleteCalendar,
  listChanges,
  rotateKey,
  setHandovers,
} from "./calendars.js";
import { MAX_BODY_BYTES, MAX_CHANGES_PAGE, MAX_CHANGES_PER_REQUEST, MAX_PUSH_SUBSCRIPTIONS_PER_CALENDAR } from "./limits.js";
import { healthStatus, runScheduled } from "./cron.js";
import { logError } from "./log.js";
import { countCreation } from "./throttle.js";
import { isValidSubscription, normalizeItemValue, normalizeLang, parseProposedKey, sanitizeHandovers } from "./validate.js";
import { isWellFormedKey, json, sha256Hex } from "./util.js";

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
  constructor(status, code, extra, headers) {
    super(code);
    this.status = status;
    this.code = code;
    this.extra = extra;
    this.headers = headers;
  }
}

async function readJsonBody(request) {
  // A declared size over the limit is refused without reading the body;
  // the real byte count (not UTF-16 characters) is checked either way.
  if (Number(request.headers.get("Content-Length") ?? 0) > MAX_BODY_BYTES) {
    throw new HttpError(413, "body_too_large");
  }
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > MAX_BODY_BYTES) throw new HttpError(413, "body_too_large");
  const text = new TextDecoder().decode(bytes);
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
  return { ...calendar, key: match[1] };
}

async function handleCreateCalendar(env, request) {
  const retryAfter = await countCreation(env, request.headers.get("CF-Connecting-IP"));
  if (retryAfter !== null) {
    throw new HttpError(429, "too_many_calendars", undefined, { "Retry-After": String(retryAfter) });
  }
  return { status: 201, body: await createCalendar(env) };
}

async function handleGetChanges(env, request, url) {
  const calendar = await requireCalendar(env, request);
  const sinceParam = url.searchParams.get("since") ?? "0";
  if (!/^\d{1,15}$/.test(sinceParam)) throw new HttpError(400, "invalid_since");
  // `limit` (optional, at least 1; larger values are capped at MAX_CHANGES_PAGE): page
  // the answer (see listChanges). Without it the whole answer comes at once,
  // as older clients expect.
  const limitParam = url.searchParams.get("limit");
  let limit = null;
  if (limitParam !== null) {
    if (!/^\d{1,15}$/.test(limitParam) || Number(limitParam) < 1) throw new HttpError(400, "invalid_limit");
    limit = Math.min(Number(limitParam), MAX_CHANGES_PAGE);
  }
  const page = await listChanges(env, calendar.id, Number(sinceParam), limit);
  return { status: 200, body: { role: calendar.role, ...page } };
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

// `newKey` (optional, recommended): the client generates the new key and
// keeps it before sending, so if the response is lost it can still find out
// whether the rotation happened (by trying the new key) instead of being
// locked out with its old one. Rotating to the key already stored is a no-op
// 200 with the same body -- that includes "rotate to the key I'm calling
// with", which is how a retry after a lost write-key response looks (the old
// key no longer works). Without `newKey` the server generates one (older clients).
async function handleRotateKey(env, request) {
  const calendar = await requireCalendar(env, request);
  const body = await readJsonBody(request);
  if (body.which !== "read" && body.which !== "write") throw new HttpError(400, "invalid_which");
  const newKey = parseProposedKey(body.newKey);
  if (newKey === null) throw new HttpError(400, "invalid_key");
  const ownKeyNoOp = newKey === calendar.key && calendar.role === body.which;
  if (calendar.role !== "write" && !ownKeyNoOp) throw new HttpError(403, "read_only");
  const key = await rotateKey(env, calendar.id, body.which, newKey);
  if (key === null) throw new HttpError(409, "key_taken");
  return { status: 200, body: body.which === "read" ? { readKey: key } : { writeKey: key } };
}

// Deletes the calendar for everyone (items and push subscriptions cascade);
// both keys stop working at once, other devices then get 401.
async function handleDeleteCalendar(env, request) {
  const calendar = await requireCalendar(env, request, { write: true });
  await deleteCalendar(env, calendar.id);
  return { status: 200, body: { ok: true } };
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
  const { others } = await env.DB.prepare(
    "SELECT COUNT(*) AS others FROM push_subscriptions WHERE calendar_id = ?1 AND id <> ?2"
  )
    .bind(calendar.id, id)
    .first();
  if (others >= MAX_PUSH_SUBSCRIPTIONS_PER_CALENDAR) throw new HttpError(413, "too_many_subscriptions");
  // Only what sending needs: extra fields would be stored unchecked otherwise.
  const { endpoint, keys } = body.subscription;
  const stored = { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } };
  await env.DB.prepare(
    `INSERT INTO push_subscriptions (id, calendar_id, subscription, created_at, lang)
     VALUES (?1, ?2, ?3, ?4, COALESCE(?5, 'en'))
     ON CONFLICT (id) DO UPDATE SET calendar_id = excluded.calendar_id, subscription = excluded.subscription,
       lang = COALESCE(?5, push_subscriptions.lang),
       last_notified_slot = CASE WHEN push_subscriptions.calendar_id = excluded.calendar_id
                                 THEN push_subscriptions.last_notified_slot END`
  )
    .bind(id, calendar.id, JSON.stringify(stored), new Date().toISOString(), normalizeLang(body.lang))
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
  "POST /api/calendars": handleCreateCalendar,
  "POST /api/calendar/delete": handleDeleteCalendar,
  "GET /api/changes": handleGetChanges,
  "POST /api/changes": handlePostChanges,
  "POST /api/keys/rotate": handleRotateKey,
  "POST /api/handovers": handlePostHandovers,
  "POST /api/push/subscribe": handleSubscribePush,
  "POST /api/push/unsubscribe": handleUnsubscribePush,
  "POST /api/push/language": handlePushLanguage,
  // Public and cheap (one primary-key range read of a few meta rows).
  // ?strict=1 is for the uptime check (.github/workflows/health.yml): 503
  // when the cron is stale or failed, or push reminders keep backing up.
  "GET /api/health": (env, request, url) => healthStatus(env, { strict: url.searchParams.get("strict") === "1" }),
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
      return json(body, status, cors);
    } catch (err) {
      if (err instanceof HttpError) {
        return json({ error: err.code, ...err.extra }, err.status, { ...cors, ...err.headers });
      }
      logError(`unhandled error: ${request.method} ${url.pathname}`, err);
      return json({ error: "internal_error" }, 500, cors);
    }
  },

  async scheduled(event, env) {
    await runScheduled(env, { now: new Date(event.scheduledTime ?? Date.now()) });
  },
};
