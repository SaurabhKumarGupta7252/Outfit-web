import { query, withTransaction } from '../../db/index.js';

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
  return withTransaction(async (client) => {
    const { rows: [notif] } = await client.query(
      'SELECT * FROM notifications WHERE id = $1 FOR UPDATE',
      [notificationId],
    );
    if (!notif) return null;
    if (notif.status === 'sent') return notif;

    if (notif.target_type === 'broadcast') {
      await client.query(
        `INSERT INTO user_notifications (notification_id, user_id)
         SELECT $1, u.id FROM users u WHERE u.deleted_at IS NULL
         ON CONFLICT (notification_id, user_id) DO NOTHING`,
        [notificationId],
      );
    } else if (notif.target_type === 'user' && notif.target_user_id) {
      await client.query(
        `INSERT INTO user_notifications (notification_id, user_id)
         VALUES ($1, $2)
         ON CONFLICT (notification_id, user_id) DO NOTHING`,
        [notificationId, notif.target_user_id],
      );
    }

    const { rows: [updated] } = await client.query(
      `UPDATE notifications SET status = 'sent', sent_at = now(), sent_by = $2, updated_at = now()
       WHERE id = $1 RETURNING *`,
      [notificationId, adminUserId],
    );
    return updated;
  });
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
