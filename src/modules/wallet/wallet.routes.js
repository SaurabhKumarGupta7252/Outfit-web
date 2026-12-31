import { Router } from 'express';
import { z } from 'zod';
import { query, withTransaction } from '../../db/index.js';
import { requireAuth } from '../../middleware/require-auth.js';
import { validate } from '../../middleware/validate.js';
import { evaluateFreeCreditEligibility, recordFreeCreditDecision } from '../../services/device-eligibility.js';
import { getSetting } from '../../services/settings.js';
import { forbidden } from '../../utils/errors.js';
import { offsetOf, pageMeta, paginationQuery } from '../../utils/pagination.js';
import { ok } from '../../utils/respond.js';
import { getUsage, getWalletForPrincipal, presentTransaction, presentWallet } from './wallet.service.js';

const walletRouter = Router();
walletRouter.use(requireAuth);

walletRouter.get('/', async (req, res) => {
  ok(res, { wallet: presentWallet(await getWalletForPrincipal(req.auth)) });
});

walletRouter.get('/transactions', validate({ query: z.object(paginationQuery) }), async (req, res) => {
  const wallet = await getWalletForPrincipal(req.auth);
  const page = req.valid.query;
  const [list, count] = await Promise.all([
    query(
      'SELECT * FROM credit_transactions WHERE wallet_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3',
      [wallet.id, page.limit, offsetOf(page)],
    ),
    query('SELECT count(*)::int AS total FROM credit_transactions WHERE wallet_id = $1', [wallet.id]),
  ]);
  ok(res, { transactions: list.rows.map(presentTransaction) }, { meta: pageMeta(page, count.rows[0].total) });
});

walletRouter.get('/usage', async (req, res) => {
  const wallet = await getWalletForPrincipal(req.auth);
  ok(res, { usage: await getUsage(wallet.id) });
});

async function guestInstallation(client, auth, lock) {
  const { rows } = await client.query(
    `SELECT d.* FROM device_installations d
       JOIN guest_sessions g ON g.installation_id = d.id
      WHERE g.id = $1 AND g.status = 'active' ${lock ? 'FOR UPDATE OF d' : ''}`,
    [auth.guestSessionId],
  );
  return rows[0] || null;
}

// Free credits belong to an installation and are claimed through its guest session.
// Registered accounts never receive a separate grant.
walletRouter.get('/eligibility', async (req, res) => {
  const { amount } = await getSetting('free_credits');
  if (req.auth.kind !== 'guest') {
    return ok(res, { eligible: false, reason: 'REGISTERED_ACCOUNT', amount });
  }
  const installation = await guestInstallation({ query }, req.auth, false);
  if (!installation) return ok(res, { eligible: false, reason: 'SESSION_EXPIRED', amount });
  ok(res, { ...(await evaluateFreeCreditEligibility({ query }, installation)), amount });
});

// Idempotent: calling it again after a successful claim returns granted=false and the same balance.
walletRouter.post('/claim-free', async (req, res) => {
  const { amount } = await getSetting('free_credits');
  if (req.auth.kind !== 'guest') {
    const wallet = await getWalletForPrincipal(req.auth);
    return ok(res, { granted: false, reason: 'REGISTERED_ACCOUNT', wallet: presentWallet(wallet) });
  }

  const result = await withTransaction(async (client) => {
    const wallet = await getWalletForPrincipal(req.auth, client);
    const installation = await guestInstallation(client, req.auth, true);
    const eligibility = await evaluateFreeCreditEligibility(client, installation);
    if (!eligibility.eligible) {
      await recordFreeCreditDecision(client, installation.id, { granted: false, reason: eligibility.reason });
      return { granted: false, reason: eligibility.reason, walletId: wallet.id };
    }
    if (amount <= 0) {
      await recordFreeCreditDecision(client, installation.id, { granted: false, reason: 'CREDIT_AMOUNT_DISABLED' });
      return { granted: false, reason: 'CREDIT_AMOUNT_DISABLED', walletId: wallet.id };
    }
    const { rows } = await client.query('SELECT fn_grant_free_credits($1, $2, $3) AS granted', [installation.id, wallet.id, amount]);
    const granted = rows[0].granted;
    await recordFreeCreditDecision(client, installation.id, { granted, reason: granted ? 'GRANTED' : 'ALREADY_CLAIMED' });
    return { granted, reason: granted ? null : 'ALREADY_CLAIMED', walletId: wallet.id };
  });

  const { rows } = await query('SELECT * FROM wallets WHERE id = $1', [result.walletId]);
  ok(res, { granted: result.granted, reason: result.reason, amount, wallet: presentWallet(rows[0]) });
});

// Grant credits after watching a rewarded ad.
// Rate-limited per wallet: one reward per cooldown window, capped per day.
walletRouter.post('/ad-reward', async (req, res) => {
  // Ads are off on production until the production AdMob setup is finished, so older app
  // builds cannot keep claiming rewards while the flag is off.
  const ads = await getSetting('ads');
  if (ads.enabled !== true) throw forbidden('Rewarded ads are not available right now.', 'ADS_DISABLED');

  const settings = await getSetting('ad_reward');
  const { credits, cooldownSeconds, maxPerDay } = settings;

  const result = await withTransaction(async (client) => {
    const wallet = await getWalletForPrincipal(req.auth, client);

    // Check daily cap
    const { rows: dailyRows } = await client.query(
      `SELECT count(*)::int AS cnt FROM credit_transactions
       WHERE wallet_id = $1 AND credit_source = 'AD_REWARD'
         AND created_at > now() - interval '1 day'`,
      [wallet.id],
    );
    if (dailyRows[0].cnt >= maxPerDay) {
      return { granted: false, reason: 'DAILY_LIMIT', credits: 0, wallet };
    }

    // Check cooldown
    const { rows: cooldownRows } = await client.query(
      `SELECT 1 FROM credit_transactions
       WHERE wallet_id = $1 AND credit_source = 'AD_REWARD'
         AND created_at > now() - make_interval(secs => $2)
       LIMIT 1`,
      [wallet.id, cooldownSeconds],
    );
    if (cooldownRows.length > 0) {
      return { granted: false, reason: 'COOLDOWN', credits: 0, wallet };
    }

    // Grant credits
    const balanceBefore = wallet.free_balance + wallet.purchased_balance;
    await client.query(
      `INSERT INTO credit_transactions
         (wallet_id, transaction_type, credit_source, amount, free_delta, purchased_delta,
          balance_before, balance_after, description)
       VALUES ($1, 'CREDIT', 'AD_REWARD', $2::integer, $2::integer, 0, $3::integer,
               $3::integer + $2::integer, 'Rewarded ad credits')`,
      [wallet.id, credits, balanceBefore],
    );
    await client.query(
      'UPDATE wallets SET free_balance = free_balance + $2::integer WHERE id = $1',
      [wallet.id, credits],
    );

    const { rows: updated } = await client.query('SELECT * FROM wallets WHERE id = $1', [wallet.id]);
    return { granted: true, reason: null, credits, wallet: updated[0] };
  });

  ok(res, { granted: result.granted, reason: result.reason, credits: result.credits, wallet: presentWallet(result.wallet) });
});

export default walletRouter;
