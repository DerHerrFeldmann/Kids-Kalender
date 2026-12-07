// Every abuse cap of the API in one place. Errors use the usual shape
// ({ error: code }); clients treat anything but 401 as a generic failure
// (sync status "error", an info alert when creating or subscribing).

/** Largest accepted request body, in bytes (413 body_too_large). */
export const MAX_BODY_BYTES = 256 * 1024;

/** Changes per POST /api/changes (413 too_many_changes); the client sends chunks of this size. */
export const MAX_CHANGES_PER_REQUEST = 200;

/**
 * Largest page of GET /api/changes for clients that ask for pages
 * (`limit`, clamped to this). A page always ends on a whole revision, so it
 * can exceed this by up to MAX_CHANGES_PER_REQUEST - 1 items. Clients that
 * send no `limit` (older app versions) still get everything at once.
 */
export const MAX_CHANGES_PAGE = 1000;

/**
 * Items per calendar, tombstones included (413 calendar_full). One item per
 * day plus "settings": 10000 is ~27 years of daily entries, so no real family
 * gets near it, while a key holder can't grow a calendar without bound.
 */
export const MAX_ITEMS_PER_CALENDAR = 10000;

/** Devices with reminders per calendar (413 too_many_subscriptions). A re-subscribing device doesn't count twice. */
export const MAX_PUSH_SUBSCRIPTIONS_PER_CALENDAR = 10;

/** Longest accepted push endpoint URL / key string (400 invalid_subscription); real ones are a few hundred characters. */
export const MAX_SUBSCRIPTION_FIELD_LENGTH = 2048;

/**
 * Calendars one IP may create per (fixed, UTC) hour (429 too_many_calendars
 * + Retry-After). Overridable with the CALENDAR_CREATE_LIMIT variable (the
 * local e2e worker raises it: all its browsers share 127.0.0.1).
 */
export const CALENDAR_CREATIONS_PER_HOUR = 10;

/** How long the throttle's salted IP hashes and daily salts are kept. */
export const THROTTLE_RETENTION_DAYS = 2;

// Monitoring (not abuse caps, but kept here so every tunable number has one home).

/**
 * GET /api/health?strict=1 answers 503 once the last cron run is older than
 * this. The cron runs every hour (and writes the heartbeat every time), so
 * 26 hours means it has stopped, not that a single run was missed.
 */
export const CRON_STALE_HOURS = 26;

/** Longest cron error text kept in the meta table (cron.lastError). */
export const CRON_ERROR_MAX_LENGTH = 200;

/**
 * Push notifications sent per cron invocation. Each one is a fetch
 * subrequest; Workers Free allows 50 per invocation including the cron's own
 * D1 calls (at most 6, a batch counts once), so 40 leaves headroom. A slot
 * with more due devices is finished by the following hourly runs.
 * CPU is the tighter bound: encrypting and signing one push costs roughly
 * 0.3 ms of native crypto (measured outside workerd), so a full batch of 40
 * may exceed the Free plan's 10 ms per invocation; lower this if many
 * devices subscribe while the worker stays on the Free plan.
 */
export const PUSH_BATCH_MAX = 40;

/**
 * GET /api/health?strict=1 answers 503 once this many consecutive cron runs
 * of the same notification slot ended with devices still waiting (more
 * than PUSH_BATCH_MAX * this devices, or devices that keep being pushed
 * back): reminders are then arriving hours late.
 */
export const PUSH_DEFERRED_RUNS_MAX = 3;
