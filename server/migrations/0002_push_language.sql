-- The language a device's user chose in the app, for the push notification
-- texts. Subscriptions from before this column existed were sent German, so
-- they keep German; new subscriptions always get an explicit value.
ALTER TABLE push_subscriptions ADD COLUMN lang TEXT NOT NULL DEFAULT 'de';
