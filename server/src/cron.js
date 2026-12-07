// The scheduled work and its heartbeat. One cron fires every full hour
// (wrangler.toml, "0 * * * *"); what runs is decided here from the
// Europe/Berlin wall clock, so daylight saving time needs no second set of
// crons:
//
// - Push countdown: one notification slot per half day, "<Berlin date>:00"
//   started at 00:00 and "<Berlin date>:12" started at 12:00 Berlin time.
//   Neither hour is ever skipped or repeated by a DST switch (those happen
//   at 02:00/03:00), so there is exactly one start per 12 hours. A run sends
//   at most PUSH_BATCH_MAX notifications; while devices of the current slot
//   are left over, the following hours continue it (01:00, 02:00 ...).
// - Expiry and throttle purge: once a day at MAINTENANCE_HOUR.
// - The heartbeat in the meta table is written on every run.
//
// Each sub-task runs on its own, so one failing (say, the expiry DELETE)
// neither skips the others nor the heartbeat. The heartbeat is what GET
// /api/health reports, so an external uptime check notices when reminders
// stop.
import { deleteExpiredCalendars } from "./calendars.js";
import { CRON_ERROR_MAX_LENGTH, CRON_STALE_HOURS, PUSH_DEFERRED_RUNS_MAX } from "./limits.js";
import { logError, logInfo, sanitizeErrorMessage } from "./log.js";
import { berlinClock, runCountdown } from "./push.js";

export { berlinClock };
import { purgeThrottle } from "./throttle.js";

/** Berlin hour of the daily clean-up (exists exactly once on DST days too). */
export const MAINTENANCE_HOUR = 3;

/** The notification slot the Berlin half day of `clock` belongs to. */
export function pushSlot(clock) {
  return `${clock.dateKey}:${clock.hour < 12 ? "00" : "12"}`;
}

/**
 * Starts the slot at its start hour, continues it in later hours of the
 * same half day while the previous run left devices over (or failed
 * outright), and otherwise does nothing. Returns the meta entries to record
 * with the heartbeat, and an error when sends were attempted and none got
 * through (the push service or our keys are broken).
 */
async function countdownTask(env, { now, clock, state, send }) {
  const slot = pushSlot(clock);
  const sameSlot = state["cron.pushSlot"] === slot;
  const starts = clock.hour % 12 === 0;
  if (!starts && !(sameSlot && state["cron.pushPending"] === "1")) return {};
  let summary;
  try {
    summary = await runCountdown(env, { now, slot, send });
  } catch (err) {
    // Nothing was marked as notified, so the next hour tries the slot again.
    return { meta: { "cron.pushSlot": slot, "cron.pushPending": "1" }, error: sanitizeErrorMessage(err) };
  }
  const deferredRuns = summary.deferred > 0 ? (sameSlot ? Number(state["cron.pushDeferredRuns"] ?? 0) : 0) + 1 : 0;
  logInfo("push run", { slot, ...summary });
  return {
    meta: {
      "cron.pushSlot": slot,
      "cron.pushPending": summary.deferred > 0 ? "1" : "0",
      "cron.lastPushFailed": String(summary.failed),
      "cron.lastPushDeferred": String(summary.deferred),
      "cron.pushDeferredRuns": String(deferredRuns),
    },
    error: summary.failed > 0 && summary.sent === 0 ? `all ${summary.failed} push sends failed` : null,
  };
}

export const CRON_TASKS = [
  { name: "countdown", run: countdownTask },
  { name: "expiry", daily: true, run: (env, { now }) => deleteExpiredCalendars(env, now) },
  { name: "throttle", daily: true, run: (env, { now }) => purgeThrottle(env, now) },
];

function upsert(env, key, value) {
  return env.DB.prepare(
    "INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value"
  ).bind(key, value);
}

async function readCronState(env) {
  // A prefix range ('/' follows '.') uses the primary key index; LIKE wouldn't.
  const { results } = await env.DB.prepare("SELECT key, value FROM meta WHERE key >= 'cron.' AND key < 'cron/'").all();
  return Object.fromEntries(results.map((r) => [r.key, r.value]));
}

/**
 * Runs the tasks due at `now`, records the heartbeat, then throws if
 * anything failed so the invocation shows up as an error in Cloudflare's
 * logs too. `send` (tests only) replaces the push transport.
 */
export async function runScheduled(env, { now, send }, tasks = CRON_TASKS) {
  const clock = berlinClock(now);
  let firstError = null;
  const fail = (name, message) => {
    firstError ??= `${name}: ${message}`.slice(0, CRON_ERROR_MAX_LENGTH);
  };
  let state = {};
  try {
    state = await readCronState(env);
  } catch (err) {
    logError("cron state read failed", err);
    fail("state", sanitizeErrorMessage(err));
  }
  const meta = {};
  for (const task of tasks) {
    if (task.daily && clock.hour !== MAINTENANCE_HOUR) continue;
    try {
      const result = await task.run(env, { now, clock, state, send });
      Object.assign(meta, result?.meta);
      if (result?.error) {
        logError(`cron task failed: ${task.name}`, result.error);
        fail(task.name, result.error);
      }
    } catch (err) {
      logError(`cron task failed: ${task.name}`, err);
      fail(task.name, sanitizeErrorMessage(err));
    }
  }
  try {
    await env.DB.batch(
      Object.entries({
        ...meta,
        "cron.lastRunAt": now.toISOString(),
        "cron.lastRunOk": firstError ? "0" : "1",
        "cron.lastError": firstError ?? "",
      }).map(([key, value]) => upsert(env, key, value))
    );
  } catch (err) {
    logError("cron heartbeat write failed", err);
    throw new Error("cron heartbeat write failed");
  }
  if (firstError) throw new Error(`cron failed: ${firstError}`);
}

const count = (value) => Number(value ?? 0);

/**
 * Body of GET /api/health. Plain mode always answers 200 / ok:true (clients
 * and the e2e setup only check that the worker is up). Strict mode answers
 * 503 / ok:false when the last cron run failed, is older than
 * CRON_STALE_HOURS, or PUSH_DEFERRED_RUNS_MAX runs in a row of the same
 * slot left devices waiting; before the very first run there is nothing to
 * judge, so 200. Only counts are exposed, never cron.lastError.
 */
export async function healthStatus(env, { strict, now = new Date() }) {
  let state;
  try {
    state = await readCronState(env);
  } catch (err) {
    logError("health: reading the cron heartbeat failed", err);
    return strict ? { status: 503, body: { ok: false, cron: null } } : { status: 200, body: { ok: true, cron: null } };
  }
  if (!state["cron.lastRunAt"]) return { status: 200, body: { ok: true, cron: null } };
  const ageMs = now.getTime() - new Date(state["cron.lastRunAt"]).getTime();
  const cron = {
    lastRunAt: state["cron.lastRunAt"],
    ageHours: Math.round(ageMs / 360000) / 10,
    lastRunOk: state["cron.lastRunOk"] === "1",
    lastPushFailed: count(state["cron.lastPushFailed"]),
    lastPushDeferred: count(state["cron.lastPushDeferred"]),
    pushDeferredRuns: count(state["cron.pushDeferredRuns"]),
  };
  const healthy =
    cron.lastRunOk && ageMs <= CRON_STALE_HOURS * 3600000 && cron.pushDeferredRuns < PUSH_DEFERRED_RUNS_MAX;
  if (strict && !healthy) return { status: 503, body: { ok: false, cron } };
  return { status: 200, body: { ok: true, cron } };
}
