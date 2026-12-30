import { query, withTransaction } from '../../db/index.js';
import { conflict } from '../../utils/errors.js';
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
      noToken: Math.max(0, (row.fcm_total ?? 0) - (row.fcm_sent ?? 0) - (row.fcm_failed ?? 0)),
      pending: row.delivery_pending ?? 0,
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

// Older broadcasts counted missing tokens as failures. Reconstruct those
// summaries from the original inbox outcomes, never from today's device tokens.
export async function deliverySummaries(rows) {
  const ids = rows.filter((n) => n.status === 'sent' &&
    (!n.fcm_total || (n.fcm_failed && n.fcm_total === n.fcm_sent + n.fcm_failed)))
    .map((n) => n.id);
  if (!ids.length) return rows;
  const { rows: counts } = await query(
    `SELECT n.id, count(*)::int AS recipients,
            count(*) FILTER (WHERE un.fcm_status = 'no_token')::int AS missing,
            count(*) FILTER (WHERE un.fcm_status = 'no_token' AND gs.linked_at <= n.sent_at)::int AS linked
       FROM notifications n JOIN user_notifications un ON un.notification_id = n.id
       JOIN users u ON u.id = un.user_id
       LEFT JOIN guest_sessions gs ON gs.id = u.guest_session_id
      WHERE n.id = ANY($1::uuid[]) GROUP BY n.id`, [ids]);
  const byId = new Map(counts.map((c) => [c.id, c]));
  return rows.map((n) => {
    const summary = byId.get(n.id);
    if (!summary) return n;
    if (!n.fcm_total) return { ...n, delivery_pending: summary.recipients };
    return { ...n, fcm_total: n.fcm_total - summary.linked,
      fcm_failed: Math.max(0, n.fcm_failed - summary.missing) };
  });
}

export async function sendNotification(notificationId, adminUserId, send = sendToTokens) {
  const result = await withTransaction(async (client) => {
    const { rows: [n] } = await client.query(
      'SELECT * FROM notifications WHERE id = $1 FOR UPDATE',
      [notificationId],
    );
    if (!n) return null;
    if (n.status === 'sent') return { notif: n, dispatch: false };

    const audience = await client.query(
      `INSERT INTO user_notifications (notification_id, user_id)
       SELECT $1, u.id FROM users u
       LEFT JOIN guest_sessions gs ON gs.id = u.guest_session_id
       WHERE u.deleted_at IS NULL AND (u.kind = 'user' OR gs.status = 'active')
         AND ($2 = 'broadcast' OR ($2 = 'user' AND u.id = $3))
       ON CONFLICT (notification_id, user_id) DO NOTHING`,
      [notificationId, n.target_type, n.target_user_id],
    );
    if (n.target_type === 'user' && !audience.rowCount) {
      throw conflict('This account is no longer eligible for notifications.');
    }

    const { rows: [updated] } = await client.query(
      `UPDATE notifications SET status = 'sent', sent_at = now(), sent_by = $2, updated_at = now()
       WHERE id = $1 RETURNING *`,
      [notificationId, adminUserId],
    );
    return { notif: { ...updated, delivery_pending: audience.rowCount }, dispatch: true };
  });

  if (!result) return null;
  const { notif, dispatch } = result;
  if (!dispatch) return (await deliverySummaries([notif]))[0];

  // Step 2: Dispatch FCM push notifications (outside transaction — network call).
  dispatchFcm(notif, send).catch((err) => logger.error({ err, notificationId: notif.id }, 'FCM dispatch failed'));
  return notif;
}

/** Send FCM to all device tokens for a notification's recipients, track delivery. */
async function dispatchFcm(notif, send) {
  // Get all user_notification rows for this notification along with device tokens.
  // device_installations has no user_id. A guest reaches its phone through its active guest
  // session; a signed-in user only through a live refresh token, so signing out (which revokes
  // it) stops that user's pushes to the phone. A merged guest session is deliberately not a link.
  const { rows: recipients } = await query(
    `WITH user_devices AS (
       SELECT u.id AS user_id, gs.installation_id
         FROM users u JOIN guest_sessions gs ON gs.id = u.guest_session_id
        WHERE gs.status = 'active'
       UNION
       SELECT rt.user_id, rt.installation_id
         FROM refresh_tokens rt
        WHERE rt.installation_id IS NOT NULL AND rt.revoked_at IS NULL AND rt.expires_at > now()
     ), eligible AS (
       SELECT un.id AS un_id, di.fcm_token,
              COALESCE(di.ssaid_hash, di.id::text) AS device,
              di.fcm_token_set_at, di.last_seen_at, di.id
         FROM user_notifications un
         JOIN user_devices ud ON ud.user_id = un.user_id
         JOIN device_installations di ON di.id = ud.installation_id
        WHERE un.notification_id = $1 AND NULLIF(trim(di.fcm_token), '') IS NOT NULL
     ), latest AS (
       SELECT DISTINCT ON (device) device, fcm_token FROM eligible
        ORDER BY device, fcm_token_set_at DESC NULLS LAST, last_seen_at DESC, id
     )
     SELECT un.id AS un_id, array_remove(array_agg(DISTINCT l.fcm_token), NULL) AS tokens
       FROM user_notifications un
       LEFT JOIN eligible e ON e.un_id = un.id
       LEFT JOIN latest l ON l.device = e.device
      WHERE un.notification_id = $1 GROUP BY un.id`,
    [notif.id],
  );

  if (!recipients.length) return;

  // Several accounts or installations can share the same token. Deduplicate
  // across the whole audience before Firebase splits it into batches.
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
  const { results } = allTokens.length ? await send(allTokens, {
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
            SET fcm_status = 'sent', fcm_error = NULL, fcm_message_id = $2, fcm_sent_at = now()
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

  // Push outcomes count distinct destinations. The remaining total is the
  // number of inbox recipients without a token, kept separate from failures.
  const sent = results.filter((result) => result.success).length;
  await query(
    `UPDATE notifications SET fcm_total = $2, fcm_sent = $3, fcm_failed = $4
     WHERE id = $1`,
    [notif.id, results.length + noTokenIds.length, sent, results.length - sent],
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
