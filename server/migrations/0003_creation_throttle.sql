-- Per-IP throttle for creating calendars (the one endpoint open to anyone).
-- The IP itself is never stored: only SHA-256(daily salt + IP), where the
-- salt is random, one per UTC day, and deleted with the rows by the daily
-- cron after 2 days -- after that a hash can't be linked to an address.
CREATE TABLE throttle_salts (
  day TEXT PRIMARY KEY,   -- "YYYY-MM-DD" (UTC)
  salt TEXT NOT NULL
);

CREATE TABLE calendar_creations (
  ip_hash TEXT NOT NULL,
  hour TEXT NOT NULL,     -- "YYYY-MM-DDTHH" (UTC): a fixed one-hour window
  count INTEGER NOT NULL,
  PRIMARY KEY (ip_hash, hour)
) WITHOUT ROWID;
