-- Small operational key/value state of the worker itself (no user data).
-- The cron writes its heartbeat here (cron.lastRunAt, cron.lastRunOk,
-- cron.lastError), which GET /api/health reports for uptime monitoring.
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
