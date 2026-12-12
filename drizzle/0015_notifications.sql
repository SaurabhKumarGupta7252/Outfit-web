-- Push notifications table: stores notifications sent from admin to users.
-- Supports targeted (single user), broadcast (all users), and topic-based notifications.

CREATE TABLE notifications (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title           VARCHAR(200) NOT NULL,
  body            TEXT NOT NULL,
  image_url       VARCHAR(2048),
  deep_link       VARCHAR(500),               -- e.g. /outfit/123, /category/abc
  target_type     VARCHAR(20) NOT NULL DEFAULT 'broadcast'
                  CHECK (target_type IN ('broadcast', 'user', 'topic')),
  target_user_id  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  target_topic    VARCHAR(100),
  status          VARCHAR(20) NOT NULL DEFAULT 'draft'
                  CHECK (status IN ('draft', 'sent', 'failed')),
  sent_at         TIMESTAMPTZ,
  sent_by         INTEGER REFERENCES users(id) ON DELETE SET NULL,
  error_message   TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- User notification inbox: tracks delivery and read status per user.
CREATE TABLE user_notifications (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  notification_id UUID NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  is_read         BOOLEAN NOT NULL DEFAULT false,
  read_at         TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),

  UNIQUE (notification_id, user_id)
);

CREATE INDEX idx_user_notifications_user ON user_notifications (user_id, is_read, created_at DESC);
CREATE INDEX idx_notifications_status ON notifications (status, created_at DESC);
