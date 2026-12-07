// Structured logging for Workers Logs: one JSON object per line,
// { level, app, msg, error?, ctx? }, so the dashboard can filter and query
// the fields (app = "apartogether" separates the worker's own lines from
// runtime noise). Only an error's name and a sanitized message are logged --
// never the error object itself, whose message or stack may carry push
// endpoints, keys or request data. String values in `ctx` are sanitized the
// same way; callers only pass counts and similar operational values.
import { CRON_ERROR_MAX_LENGTH } from "./limits.js";

export const LOG_APP = "apartogether";

function redact(text) {
  return text
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>")
    .replace(/[A-Za-z0-9_\-+/=]{20,}/g, "<redacted>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, CRON_ERROR_MAX_LENGTH);
}

/**
 * "Name: message", with URLs (push endpoints) and long token-like strings
 * (calendar keys, key material, hashes) replaced, cut to CRON_ERROR_MAX_LENGTH.
 */
export function sanitizeErrorMessage(err) {
  return redact(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
}

function sanitizeContext(ctx) {
  return Object.fromEntries(
    Object.entries(ctx).map(([k, v]) => [k, typeof v === "number" || typeof v === "boolean" || v === null ? v : redact(String(v))])
  );
}

function emit(level, msg, fields) {
  const line = JSON.stringify({ level, app: LOG_APP, msg, ...fields });
  if (level === "error") console.error(line);
  else console.log(line);
}

export function logError(msg, err, ctx) {
  emit("error", msg, { error: sanitizeErrorMessage(err), ...(ctx ? { ctx: sanitizeContext(ctx) } : {}) });
}

export function logInfo(msg, ctx) {
  emit("info", msg, ctx ? { ctx: sanitizeContext(ctx) } : {});
}
