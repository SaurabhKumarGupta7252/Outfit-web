import { Router } from 'express';
import { config } from '../../config/env.js';
import { getSetting } from '../../services/settings.js';
import { ok } from '../../utils/respond.js';
import { requireAuth, requireUser } from '../../middleware/require-auth.js';
import { validate } from '../../middleware/validate.js';
import { offsetOf, pageMeta, paginationQuery } from '../../utils/pagination.js';
import { z } from 'zod';
import { listActivePacks, listMyPurchases, verifyPurchase, verifyBody } from '../purchases/purchases.service.js';

const storeRouter = Router();

// Prices are intentionally absent: the app reads localized prices from Google Play Billing
// using these product IDs. The credit amount for a product always comes from this table.
// The plans (credit packs) the admin has switched on, in display order. The app asks
// Google Play for the localized price of each productId.
storeRouter.get('/products', async (_req, res) => {
  const packs = await listActivePacks();
  ok(res, {
    products: packs.map((p) => ({
      productId: p.productId,
      name: p.name,
      credits: p.credits,
      badge: p.badge,
      description: p.description,
      isRecommended: p.isRecommended,
      displayOrder: p.displayOrder,
    })),
  });
});

// After Google Play reports a purchase, the app sends it here. Credits are added once;
// the app completes (consumes) the purchase only when status is "credited".
storeRouter.post('/purchases', requireAuth, validate({ body: verifyBody }), async (req, res) => {
  const userId = req.auth.userId;
  if (!userId) return ok(res, { error: 'Guest session too old — reopen the app to enable purchases.' }, { status: 403 });
  const result = await verifyPurchase(userId, req.valid.body);
  const status = result.purchase.status === 'pending' ? 202 : 200;
  ok(res, result, { status });
});

storeRouter.get('/purchases', requireAuth, validate({ query: z.object(paginationQuery) }), async (req, res) => {
  const page = req.valid.query;
  if (!req.auth.userId) return ok(res, { purchases: [] }, { meta: pageMeta(page, 0) });
  const result = await listMyPurchases(req.auth.userId, page.limit, offsetOf(page));
  ok(res, { purchases: result.purchases }, { meta: pageMeta(page, result.total) });
});

storeRouter.get('/config', async (_req, res) => {
  const [{ credits }, { amount }, ads, adReward] = await Promise.all([
    getSetting('generation_cost'),
    getSetting('free_credits'),
    getSetting('ads'),
    getSetting('ad_reward'),
  ]);
  const adsEnabled = ads.enabled === true;
  ok(res, {
    provider: 'google_play',
    packageName: config.googlePlay.packageName,
    purchasesEnabled: config.googlePlay.hasServiceAccount && Boolean(config.googlePlay.packageName),
    guestPurchasesAllowed: true,
    generationCostCredits: credits,
    freeCreditsAmount: amount,
    // The app must not load any ad (banner, interstitial or rewarded) when this is false.
    // It is false on production until the production AdMob setup is finished.
    adsEnabled,
    rewardedAdCredits: adsEnabled ? adReward.credits : 0,
  });
});

export default storeRouter;
