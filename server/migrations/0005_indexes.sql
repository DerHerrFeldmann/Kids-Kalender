-- The daily expiry (DELETE FROM calendars WHERE last_active_at < ?) scanned
-- the whole calendars table; with this index it only visits expired rows.
-- Additive and idempotent: safe to apply to the live database at any time.
CREATE INDEX IF NOT EXISTS calendars_by_last_active ON calendars (last_active_at);
