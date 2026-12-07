// The scheduled work and its heartbeat. Each sub-task runs on its own, so one
// failing (say, the expiry DELETE) neither skips the others nor the
// heartbeat. The heartbeat in the meta table is what GET /api/health
// reports, so an external uptime check notices when reminders stop.
import { deleteExpiredCalendars } from "./calendars.js";
import { CRON_ERROR_MAX_LENGTH, CRON_STALE_HOURS } from "./limits.js";
import { logError, sanitizeErrorMessage } from "./log.js";
import { runCountdown } from "./push.js";
import { purgeThrottle } from "./throttle.js";

// `cron` distinguishes the two daily crons so each gets its own
// notification slot instead of the second one being skipped as
// "already notified for that date".
export const CRON_TASKS = [
  { name: "countdown", run: (env, { now, cron }) => runCountdown(env, { now, slot: `${now.toISOString().slice(0, 10)}:${cron}` }) },
  { name: "expiry", run: (env, { now }) => deleteExpiredCalendars(env, now) },
  { name: "throttle", run: (env, { now }) => purgeThrottle(env, now) },
];

function upsert(env, key, value) {
  return env.DB.prepare(
    "INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value"
  ).bind(key, value);
}

/**
 * Runs every task, records the heartbeat, then throws if anything failed so
 * the invocation shows up as an error in Cloudflare's logs too.
 */
export async function runScheduled(env, { now, cron }, tasks = CRON_TASKS) {
  let firstError = null;
  for (const task of tasks) {
    try {
      await task.run(env, { now, cron });
    } catch (err) {
      logError(`cron task failed: ${task.name}`, err);
      firstError ??= `${task.name}: ${sanitizeErrorMessage(err)}`.slice(0, CRON_ERROR_MAX_LENGTH);
    }
  }
  try {
    await env.DB.batch([
      upsert(env, "cron.lastRunAt", now.toISOString()),
      upsert(env, "cron.lastRunOk", firstError ? "0" : "1"),
      upsert(env, "cron.lastError", firstError ?? ""),
    ]);
  } catch (err) {
    logError("cron heartbeat write failed", err);
    throw new Error("cron heartbeat write failed");
  }
  if (firstError) throw new Error(`cron failed: ${firstError}`);
}

async function readHeartbeat(env) {
  const { results } = await env.DB.prepare(
    "SELECT key, value FROM meta WHERE key IN ('cron.lastRunAt', 'cron.lastRunOk')"
  ).all();
  const values = Object.fromEntries(results.map((r) => [r.key, r.value]));
  if (!values["cron.lastRunAt"]) return null;
  return { lastRunAt: values["cron.lastRunAt"], ok: values["cron.lastRunOk"] === "1" };
}

/**
 * Body of GET /api/health. Plain mode always answers 200 / ok:true (clients
 * and the e2e setup only check that the worker is up). Strict mode answers
 * 503 / ok:false when the last cron run failed or is older than
 * CRON_STALE_HOURS; before the very first run there is nothing to judge, so 200.
 */
export async function healthStatus(env, { strict, now = new Date() }) {
  let heartbeat;
  try {
    heartbeat = await readHeartbeat(env);
  } catch (err) {
    logError("health: reading the cron heartbeat failed", err);
    return strict ? { status: 503, body: { ok: false, cron: null } } : { status: 200, body: { ok: true, cron: null } };
  }
  if (!heartbeat) return { status: 200, body: { ok: true, cron: null } };
  const ageMs = now.getTime() - new Date(heartbeat.lastRunAt).getTime();
  const cron = {
    lastRunAt: heartbeat.lastRunAt,
    ageHours: Math.round(ageMs / 360000) / 10,
    lastRunOk: heartbeat.ok,
  };
  const healthy = heartbeat.ok && ageMs <= CRON_STALE_HOURS * 3600000;
  if (strict && !healthy) return { status: 503, body: { ok: false, cron } };
  return { status: 200, body: { ok: true, cron } };
}
