import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../../middleware/validate.js';
import { ok } from '../../utils/respond.js';
import * as accounts from '../../services/provider-accounts.js';

export const providerAccountsRouter = Router();
const params = z.object({ id: z.string().uuid() });
const fields = {
  accountName: z.string().trim().min(1).max(160),
  apiKey: z.string().trim().min(8).max(4096).regex(/^\S+$/, 'API key cannot contain whitespace'),
  secretKey: z.string().trim().max(4096).nullable(),
  enabled: z.boolean(),
  priority: z.number().int().min(0).max(100000),
};
providerAccountsRouter.get('/', async (_req, res) => ok(res, { providers: await accounts.accountInventory() }));
providerAccountsRouter.post('/', validate({ body: z.object({
  ...Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v.optional()])),
  provider: z.enum(['magic_hour', 'youcam']), apiKey: fields.apiKey,
}).strict() }), async (req, res) => {
  const account = await accounts.createAccount(req.valid.body);
  ok(res, { account: await accounts.refreshAccount(account.id) }, { status: 201 });
});
providerAccountsRouter.patch('/:id', validate({ params, body: z.object(fields).partial().strict() }), async (req, res) => {
  const account = await accounts.updateAccount(req.valid.params.id, req.valid.body);
  ok(res, { account: account.id !== req.valid.params.id ? await accounts.refreshAccount(account.id) : account });
});
providerAccountsRouter.delete('/:id', validate({ params }), async (req, res) => {
  await accounts.deleteAccount(req.valid.params.id);
  ok(res, { deleted: true });
});
providerAccountsRouter.post('/:id/refresh', validate({ params }), async (req, res) => {
  ok(res, { account: await accounts.refreshAccount(req.valid.params.id) });
});
