-- FCM push delivery tracking.
-- Adds device FCM tokens and per-device delivery status on user_notifications.

-- FCM token per device installation (one token per install, updated on refresh).
ALTER TABLE device_installations
  ADD COLUMN fcm_token        TEXT,
  ADD COLUMN fcm_token_set_at TIMESTAMPTZ;

CREATE INDEX idx_device_installations_fcm ON device_installations (fcm_token)
  WHERE fcm_token IS NOT NULL;

-- Delivery tracking on user_notifications.
ALTER TABLE user_notifications
  ADD COLUMN fcm_status     VARCHAR(20) DEFAULT 'pending'
              CHECK (fcm_status IN ('pending', 'sent', 'failed', 'no_token')),
  ADD COLUMN fcm_message_id TEXT,
  ADD COLUMN fcm_error      TEXT,
  ADD COLUMN fcm_sent_at    TIMESTAMPTZ;

-- Aggregate delivery counts on the notification itself (updated after each send).
ALTER TABLE notifications
  ADD COLUMN fcm_total  INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN fcm_sent   INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN fcm_failed INTEGER NOT NULL DEFAULT 0;
