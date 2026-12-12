import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../../middleware/require-auth.js';
import { validate } from '../../middleware/validate.js';
import { paginationQuery, pageMeta, offsetOf } from '../../utils/pagination.js';
import { ok } from '../../utils/respond.js';
import {
  getUserNotifications,
  getUnreadCount,
  markRead,
  markAllRead,
  presentUserNotification,
} from './notifications.service.js';

const notificationsRouter = Router();
notificationsRouter.use(requireAuth);

notificationsRouter.get('/', validate({
  query: z.object({
    ...paginationQuery,
    unreadOnly: z.enum(['true', 'false']).optional().transform((v) => v === 'true'),
  }),
}), async (req, res) => {
  if (req.auth.kind !== 'user') return ok(res, { notifications: [], unreadCount: 0 }, { meta: { page: 1, limit: 20, total: 0, pages: 0 } });
  const { unreadOnly, ...page } = req.valid.query;
  const result = await getUserNotifications(req.auth.userId, { limit: page.limit, offset: offsetOf(page), unreadOnly });
  ok(res, {
    notifications: result.notifications.map(presentUserNotification),
    unreadCount: await getUnreadCount(req.auth.userId),
  }, { meta: pageMeta(page, result.total) });
});

notificationsRouter.get('/unread-count', async (req, res) => {
  if (req.auth.kind !== 'user') return ok(res, { unreadCount: 0 });
  ok(res, { unreadCount: await getUnreadCount(req.auth.userId) });
});

notificationsRouter.post('/mark-read', validate({
  body: z.object({
    ids: z.array(z.string().uuid()).min(1).max(100),
  }).strict(),
}), async (req, res) => {
  if (req.auth.kind !== 'user') return ok(res, { marked: 0 });
  const marked = await markRead(req.auth.userId, req.valid.body.ids);
  ok(res, { marked, unreadCount: await getUnreadCount(req.auth.userId) });
});

notificationsRouter.post('/mark-all-read', async (req, res) => {
  if (req.auth.kind !== 'user') return ok(res, { marked: 0 });
  const marked = await markAllRead(req.auth.userId);
  ok(res, { marked, unreadCount: 0 });
});

export default notificationsRouter;
