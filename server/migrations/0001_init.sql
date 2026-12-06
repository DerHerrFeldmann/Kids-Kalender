-- One row per shared calendar. There are no accounts: access is a pair of
-- long random keys, of which only the SHA-256 hashes are stored.
CREATE TABLE calendars (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  write_hash TEXT NOT NULL UNIQUE,
  read_hash TEXT NOT NULL UNIQUE,
  -- Monotonic change counter; every accepted write request bumps it once.
  rev INTEGER NOT NULL DEFAULT 0,
  -- Upcoming handovers, written by parents' devices, read by the push cron.
  handovers TEXT NOT NULL DEFAULT '[]',
  handovers_synced_at TEXT,
  created_at TEXT NOT NULL,
  last_active_at TEXT NOT NULL
);

-- Key/value items of a calendar ("d:YYYY-MM-DD" days and "settings").
-- Deletions stay as tombstones (deleted = 1) so other devices learn of them.
CREATE TABLE items (
  calendar_id INTEGER NOT NULL REFERENCES calendars(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  value TEXT,
  rev INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (calendar_id, key)
) WITHOUT ROWID;

CREATE INDEX items_by_rev ON items (calendar_id, rev);

CREATE TABLE push_subscriptions (
  id TEXT PRIMARY KEY,
  calendar_id INTEGER NOT NULL REFERENCES calendars(id) ON DELETE CASCADE,
  subscription TEXT NOT NULL,
  last_notified_slot TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX push_subscriptions_by_calendar ON push_subscriptions (calendar_id);
