import { query, withTransaction } from '../../db/index.js';
import { logger } from '../../logger.js';
import { sendToTokens } from '../../services/fcm.js';

export function presentNotification(row) {
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    imageUrl: row.image_url ?? null,
    deepLink: row.deep_link ?? null,
    targetType: row.target_type,
    targetUserId: row.target_user_id ?? null,
    targetTopic: row.target_topic ?? null,
    status: row.status,
    sentAt: row.sent_at ?? null,
    sentBy: row.sent_by ?? null,
    errorMessage: row.error_message ?? null,
    delivery: {
      total: row.fcm_total ?? 0,
      sent: row.fcm_sent ?? 0,
      failed: row.fcm_failed ?? 0,
    },
    createdAt: row.created_at,
  };
}

export function presentUserNotification(row) {
  return {
    id: row.id,
    notificationId: row.notification_id,
    title: row.title,
    body: row.body,
    imageUrl: row.image_url ?? null,
    deepLink: row.deep_link ?? null,
    isRead: row.is_read,
    readAt: row.read_at ?? null,
    createdAt: row.created_at,
  };
}

export async function createNotification({ title, body, imageUrl, deepLink, targetType, targetUserId, targetTopic }) {
  const { rows: [row] } = await query(
    `INSERT INTO notifications (title, body, image_url, deep_link, target_type, target_user_id, target_topic)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [title, body, imageUrl ?? null, deepLink ?? null, targetType, targetUserId ?? null, targetTopic ?? null],
  );
  return row;
}

export async function sendNotification(notificationId, adminUserId) {
  // Step 1: DB transaction — insert user_notifications, mark notification sent.
  const notif = await withTransaction(async (client) => {
    const { rows: [n] } = await client.query(
      'SELECT * FROM notifications WHERE id = $1 FOR UPDATE',
      [notificationId],
    );
    if (!n) return null;
    if (n.status === 'sent') return n;

    if (n.target_type === 'broadcast') {
      await client.query(
        `INSERT INTO user_notifications (notification_id, user_id)
         SELECT $1, u.id FROM users u WHERE u.deleted_at IS NULL
         ON CONFLICT (notification_id, user_id) DO NOTHING`,
        [notificationId],
      );
    } else if (n.target_type === 'user' && n.target_user_id) {
      await client.query(
        `INSERT INTO user_notifications (notification_id, user_id)
         VALUES ($1, $2)
         ON CONFLICT (notification_id, user_id) DO NOTHING`,
        [notificationId, n.target_user_id],
      );
    }

    const { rows: [updated] } = await client.query(
      `UPDATE notifications SET status = 'sent', sent_at = now(), sent_by = $2, updated_at = now()
       WHERE id = $1 RETURNING *`,
      [notificationId, adminUserId],
    );
    return updated;
  });

  if (!notif) return null;

  // Step 2: Dispatch FCM push notifications (outside transaction — network call).
  dispatchFcm(notif).catch((err) => logger.error({ err, notificationId: notif.id }, 'FCM dispatch failed'));
  return notif;
}

/** Send FCM to all device tokens for a notification's recipients, track delivery. */
async function dispatchFcm(notif) {
  // Get all user_notification rows for this notification along with device tokens.
  // device_installations has no user_id: a user reaches an installation through its own guest
  // session (shadow guest row), a guest session merged into the account, or a live refresh token.
  const { rows: recipients } = await query(
    `WITH user_devices AS (
       SELECT u.id AS user_id, gs.installation_id
         FROM users u JOIN guest_sessions gs ON gs.id = u.guest_session_id
        WHERE gs.status = 'active'
       UNION
       SELECT gs.linked_user_id, gs.installation_id
         FROM guest_sessions gs WHERE gs.linked_user_id IS NOT NULL
       UNION
       SELECT rt.user_id, rt.installation_id
         FROM refresh_tokens rt
        WHERE rt.installation_id IS NOT NULL AND rt.revoked_at IS NULL AND rt.expires_at > now()
     )
     SELECT un.id AS un_id, un.user_id,
            array_remove(array_agg(DISTINCT di.fcm_token), NULL) AS tokens
       FROM user_notifications un
       LEFT JOIN user_devices ud ON ud.user_id = un.user_id
       LEFT JOIN device_installations di ON di.id = ud.installation_id AND di.fcm_token IS NOT NULL
      WHERE un.notification_id = $1
      GROUP BY un.id, un.user_id`,
    [notif.id],
  );

  if (!recipients.length) return;

  // One device can belong to several recipients (a guest account and the account it was
  // merged into), so send each token once and record the result on every recipient it covers.
  const tokenToUnIds = new Map();
  for (const r of recipients) {
    for (const token of r.tokens) {
      if (!tokenToUnIds.has(token)) tokenToUnIds.set(token, []);
      tokenToUnIds.get(token).push(r.un_id);
    }
  }
  const allTokens = [...tokenToUnIds.keys()];

  // Mark users with no token as no_token.
  const noTokenIds = recipients.filter((r) => !r.tokens.length).map((r) => r.un_id);
  if (noTokenIds.length) {
    await query(
      `UPDATE user_notifications SET fcm_status = 'no_token'
       WHERE id = ANY($1::uuid[])`,
      [noTokenIds],
    );
  }

  // Send via FCM.
  const { results } = allTokens.length ? await sendToTokens(allTokens, {
    title: notif.title,
    body: notif.body,
    imageUrl: notif.image_url ?? undefined,
    deepLink: notif.deep_link ?? undefined,
  }) : { results: [] };

  // Update each user_notification with the best result for that user.
  for (const result of results) {
    const unIds = tokenToUnIds.get(result.token);
    if (!unIds) continue;
    if (result.success) {
      await query(
        `UPDATE user_notifications
            SET fcm_status = 'sent', fcm_message_id = $2, fcm_sent_at = now()
          WHERE id = ANY($1::uuid[]) AND (fcm_status IS NULL OR fcm_status = 'pending' OR fcm_status = 'failed')`,
        [unIds, result.messageId],
      );
    } else {
      await query(
        `UPDATE user_notifications
            SET fcm_status = 'failed', fcm_error = $2
          WHERE id = ANY($1::uuid[]) AND (fcm_status IS NULL OR fcm_status = 'pending')`,
        [unIds, result.error],
      );
      // Also prune invalid tokens.
      if (result.error === 'messaging/registration-token-not-registered' || result.error === 'messaging/invalid-registration-token') {
        await query(
          'UPDATE device_installations SET fcm_token = NULL, fcm_token_set_at = NULL WHERE fcm_token = $1',
          [result.token],
        );
      }
    }
  }

  // Update aggregate delivery counts on the notification.
  const { rows: [agg] } = await query(
    `SELECT
       count(*)                                   AS total,
       count(*) FILTER (WHERE fcm_status = 'sent') AS sent,
       count(*) FILTER (WHERE fcm_status IN ('failed', 'no_token')) AS failed
     FROM user_notifications WHERE notification_id = $1`,
    [notif.id],
  );
  await query(
    `UPDATE notifications SET fcm_total = $2, fcm_sent = $3, fcm_failed = $4
     WHERE id = $1`,
    [notif.id, Number(agg.total), Number(agg.sent), Number(agg.failed)],
  );
}

export async function getUserNotifications(userId, { limit, offset, unreadOnly }) {
  const params = [userId];
  let filter = '';
  if (unreadOnly) filter = ' AND un.is_read = false';

  const [list, count] = await Promise.all([
    query(
      `SELECT un.id, un.notification_id, n.title, n.body, n.image_url, n.deep_link,
              un.is_read, un.read_at, un.created_at
         FROM user_notifications un
         JOIN notifications n ON n.id = un.notification_id
        WHERE un.user_id = $1${filter}
        ORDER BY un.created_at DESC
        LIMIT $2 OFFSET $3`,
      [userId, limit, offset],
    ),
    query(
      `SELECT count(*)::int AS total FROM user_notifications un WHERE un.user_id = $1${filter}`,
      [userId],
    ),
  ]);
  return { notifications: list.rows, total: count.rows[0].total };
}

export async function getUnreadCount(userId) {
  const { rows: [{ count }] } = await query(
    'SELECT count(*)::int AS count FROM user_notifications WHERE user_id = $1 AND is_read = false',
    [userId],
  );
  return count;
}

export async function markRead(userId, notificationIds) {
  const placeholders = notificationIds.map((_, i) => `$${i + 2}`).join(', ');
  const { rowCount } = await query(
    `UPDATE user_notifications SET is_read = true, read_at = now()
     WHERE user_id = $1 AND id IN (${placeholders}) AND is_read = false`,
    [userId, ...notificationIds],
  );
  return rowCount;
}

export async function markAllRead(userId) {
  const { rowCount } = await query(
    'UPDATE user_notifications SET is_read = true, read_at = now() WHERE user_id = $1 AND is_read = false',
    [userId],
  );
  return rowCount;
}

export async function deleteNotification(notificationId) {
  const { rowCount } = await query('DELETE FROM notifications WHERE id = $1', [notificationId]);
  return rowCount > 0;
}
