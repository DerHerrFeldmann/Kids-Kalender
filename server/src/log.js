// Error logging for Workers Logs. Every line starts with LOG_PREFIX so the
// worker's own errors can be filtered from runtime noise. Only the error's
// name and a sanitized message are logged -- never the error object itself,
// whose message or stack may carry push endpoints, keys or request data.
import { CRON_ERROR_MAX_LENGTH } from "./limits.js";

export const LOG_PREFIX = "[apartogether]";

/**
 * "Name: message", with URLs (push endpoints) and long token-like strings
 * (calendar keys, key material, hashes) replaced, cut to CRON_ERROR_MAX_LENGTH.
 */
export function sanitizeErrorMessage(err) {
  const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return text
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>")
    .replace(/[A-Za-z0-9_\-+/=]{20,}/g, "<redacted>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, CRON_ERROR_MAX_LENGTH);
}

export function logError(context, err) {
  console.error(`${LOG_PREFIX} ${context}`, sanitizeErrorMessage(err));
}
