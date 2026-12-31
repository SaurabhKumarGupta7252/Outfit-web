import { z } from 'zod';
import { query, withTransaction } from '../../db/index.js';
import { AppError, badRequest, conflict, notFound } from '../../utils/errors.js';
import { logger } from '../../logger.js';
import * as play from '../../services/google-play.js';
import { getSetting } from '../../services/settings.js';
import { ensureUserWallet, resolveWalletForUser, presentWallet } from '../wallet/wallet.service.js';

// Flow for one Google Play purchase:
//   app buys a pack → sends {productId, purchaseToken} → server asks Google about the token
//   → purchased: add the pack's credits once (ledger key play:<token>) → app completes it
//   → pending: stored as pending; the app sends it again when Google finishes the payment
//   → cancelled/invalid: stored as failed, no credits; Google refunds an unfinished purchase
// Refunds and chargebacks are found with "voided purchases" and reversed (revoked).

// ─── Validation ──────────────────────────────────────────────────────────────

export const verifyBody = z.object({
  productId: z.string().trim().min(1).max(64),
  purchaseToken: z.string().trim().min(10).max(4096),
  orderId: z.string().trim().max(128).optional(),
}).strict();

const productIdRule = z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9._]*$/, 'Use lowercase letters, digits, "." and "_" (as in Play Console).').max(64);

export const packFields = {
  productId: productIdRule,
  name: z.string().trim().min(1).max(80),
  credits: z.number().int().min(1).max(1_000_000),
  badge: z.string().trim().max(24).nullable().optional().transform((v) => v || null),
  description: z.string().trim().max(120).nullable().optional().transform((v) => v || null),
  isActive: z.boolean().optional(),
  isRecommended: z.boolean().optional(),
  displayOrder: z.number().int().min(0).max(100000).optional(),
};

export const adminPurchaseQuery = z.object({
  status: z.enum(['pending', 'credited', 'failed', 'revoked', 'all']).default('all'),
  search: z.string().trim().max(120).optional(),
  page: z.coerce.number().int().min(1).max(10000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

// ─── Pure helpers (unit tested) ──────────────────────────────────────────────

/** The id the app passes to Google as obfuscatedAccountId, tying a purchase to one account. */
export const accountTag = (userId) => `u${userId}`;

/**
 * What a Google Play ProductPurchase means for us.
 * purchaseState: 0 purchased, 1 cancelled, 2 pending.
 */
export function interpretPlayPurchase(playPurchase, userId) {
  const account = playPurchase?.obfuscatedExternalAccountId;
  if (account && account !== accountTag(userId)) return { state: 'failed', code: 'ACCOUNT_MISMATCH', message: 'This purchase belongs to another account.' };
  switch (playPurchase?.purchaseState) {
    case 0: return { state: 'purchased' };
    case 2: return { state: 'pending' };
    case 1: return { state: 'failed', code: 'PURCHASE_CANCELLED', message: 'Google Play cancelled this purchase.' };
    default: return { state: 'failed', code: 'PURCHASE_UNKNOWN', message: 'Google Play returned an unknown purchase state.' };
  }
}

/** How many credits a reversal can take back without making the balance negative. */
export function reversalSplit(wallet, credits) {
  const fromPurchased = Math.min(wallet.purchased_balance, credits);
  const fromFree = Math.min(wallet.free_balance, credits - fromPurchased);
  return { fromPurchased, fromFree, total: fromPurchased + fromFree, shortfall: credits - fromPurchased - fromFree };
}

export function presentPack(row) {
  return {
    id: row.id,
    productId: row.product_id,
    name: row.package_name,
    credits: row.credits,
    badge: row.badge ?? null,
    description: row.description ?? null,
    isActive: row.is_active,
    isRecommended: row.is_recommended ?? false,
    displayOrder: row.display_order,
    purchases: row.purchase_count ?? undefined,
  };
}

export function presentPurchase(row) {
  return {
    id: row.id,
    productId: row.product_id,
    credits: row.credits,
    status: row.status,
    orderId: row.order_id,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    creditedAt: row.credited_at,
    revokedAt: row.revoked_at,
    revokedCredits: row.revoked_credits,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function presentAdminPurchase(row) {
  return {
    ...presentPurchase(row),
    userId: row.user_id,
    email: row.email ?? null,
    packName: row.package_name ?? null,
    adminNote: row.admin_note,
    isTest: Boolean(row.play_state?.purchaseType === 0),
    purchaseTokenTail: row.purchase_token ? `…${row.purchase_token.slice(-10)}` : null,
  };
}

// ─── Packs (plans) ───────────────────────────────────────────────────────────

export async function listActivePacks() {
  const { rows } = await query('SELECT * FROM credit_packages WHERE is_active ORDER BY display_order, credits');
  return rows.map(presentPack);
}

export async function adminListPacks() {
  const { rows } = await query(
    `SELECT p.*, (SELECT count(*)::int FROM purchases x WHERE x.package_id = p.id AND x.status IN ('credited', 'revoked')) AS purchase_count
       FROM credit_packages p ORDER BY p.display_order, p.credits`,
  );
  return rows.map(presentPack);
}

const packColumns = { productId: 'product_id', name: 'package_name', credits: 'credits', badge: 'badge', description: 'description', isActive: 'is_active', isRecommended: 'is_recommended', displayOrder: 'display_order' };

async function runPack(sql, params) {
  try {
    return await query(sql, params);
  } catch (error) {
    if (error.code === '23505') throw conflict('A plan with this product ID already exists.', 'PRODUCT_EXISTS');
    throw error;
  }
}

export async function createPack(body) {
  const entries = Object.entries(body).filter(([, v]) => v !== undefined);
  const { rows: [row] } = await runPack(
    `INSERT INTO credit_packages (${entries.map(([k]) => packColumns[k]).join(', ')})
     VALUES (${entries.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
    entries.map(([, v]) => v),
  );
  return presentPack(row);
}

export async function updatePack(id, body) {
  const entries = Object.entries(body).filter(([, v]) => v !== undefined);
  if (!entries.length) throw badRequest('Nothing to update.');
  if (body.isRecommended === true) {
    await query(`UPDATE credit_packages SET is_recommended = false, updated_at = now() WHERE is_recommended AND id <> $1`, [id]);
  }
  const { rows: [row] } = await runPack(
    `UPDATE credit_packages SET ${entries.map(([k], i) => `${packColumns[k]} = $${i + 2}`).join(', ')}, updated_at = now()
      WHERE id = $1 RETURNING *`,
    [id, ...entries.map(([, v]) => v)],
  );
  if (!row) throw notFound('Plan not found.');
  return presentPack(row);
}

/** Deletes a plan nobody has bought; plans with purchases can only be switched off. */
export async function deletePack(id) {
  const { rows: [used] } = await query(`SELECT 1 FROM purchases WHERE package_id = $1 LIMIT 1`, [id]);
  if (used) throw conflict('This plan has purchases, so it can only be switched off, not deleted.', 'PLAN_IN_USE');
  const { rowCount } = await query('DELETE FROM credit_packages WHERE id = $1', [id]);
  if (!rowCount) throw notFound('Plan not found.');
}

// ─── Play product price management ──────────────────────────────────────────

function moneyToNumber(money) {
  if (!money) return null;
  return Number(money.units || 0) + Number(money.nanos || 0) / 1e9;
}

function numberToMoney(amount, currencyCode) {
  const units = Math.floor(amount);
  const nanos = Math.round((amount - units) * 1e9);
  return { currencyCode, units: String(units), nanos };
}

// ─── New API (onetimeproducts) price helpers ────────────────────────────────

function extractPriceNew(product, regionCode = 'IN') {
  for (const opt of product.purchaseOptions || []) {
    if (!opt.buyOption) continue;
    for (const cfg of opt.regionalPricingAndAvailabilityConfigs || []) {
      if (cfg.regionCode === regionCode && cfg.price) {
        return { purchaseOptionId: opt.purchaseOptionId, state: opt.state, regionCode, currencyCode: cfg.price.currencyCode, price: moneyToNumber(cfg.price) };
      }
    }
  }
  return null;
}

function getPlayPriceNew(product) {
  const inr = extractPriceNew(product, 'IN');
  const regions = [];
  for (const opt of product.purchaseOptions || []) {
    if (!opt.buyOption) continue;
    for (const cfg of opt.regionalPricingAndAvailabilityConfigs || []) {
      if (cfg.price) regions.push({ regionCode: cfg.regionCode, currencyCode: cfg.price.currencyCode, price: moneyToNumber(cfg.price) });
    }
  }
  return { inrPrice: inr, regions };
}

// ─── Legacy API (inappproducts) price helpers ───────────────────────────────

function extractPriceLegacy(product, regionCode = 'IN') {
  const prices = product.prices || {};
  const entry = prices[regionCode];
  if (!entry) return null;
  const micros = Number(entry.priceMicros || 0);
  return { regionCode, currencyCode: entry.currency, price: micros / 1_000_000 };
}

function getPlayPriceLegacy(product) {
  const inr = extractPriceLegacy(product, 'IN');
  const regions = [];
  for (const [code, entry] of Object.entries(product.prices || {})) {
    const micros = Number(entry.priceMicros || 0);
    regions.push({ regionCode: code, currencyCode: entry.currency, price: micros / 1_000_000 });
  }
  return { inrPrice: inr, regions };
}

// ─── Public getPlayPrice / updatePlayPrice ──────────────────────────────────

export async function getPlayPrice(productId) {
  const { api, data } = await play.getInAppProduct(productId);
  const result = api === 'oneTimeProducts' ? getPlayPriceNew(data) : getPlayPriceLegacy(data);
  return { productId, api, ...result };
}

export async function updatePlayPrice(productId, priceINR) {
  const { api, data: product } = await play.getInAppProduct(productId);

  if (api === 'inappproducts') {
    const priceMicros = String(Math.round(priceINR * 1_000_000));
    const baseMoney = numberToMoney(priceINR, 'INR');
    const converted = await play.convertRegionPrices(baseMoney);

    const prices = { IN: { priceMicros, currency: 'INR' } };
    for (const [code, entry] of Object.entries(converted.convertedRegionPrices || {})) {
      if (code === 'IN') continue;
      const m = entry.price;
      prices[code] = { priceMicros: String(Number(m.units || 0) * 1_000_000 + Math.round(Number(m.nanos || 0) / 1000)), currency: m.currencyCode };
    }

    const updated = await play.patchLegacyProduct(productId, { ...product, prices });
    const result = getPlayPriceLegacy(updated);
    return { productId, ...result, regionsUpdated: Object.keys(prices).length };
  }

  const regionsVersion = product.regionsVersion?.version;
  if (!regionsVersion) throw new play.PlayError('Could not read the regions version from the product.', { code: 'play_error' });

  const buyOption = (product.purchaseOptions || []).find((o) => o.buyOption);
  if (!buyOption) throw new play.PlayError('This product has no buy option in Google Play. Create it in Play Console first.', { code: 'play_error' });

  const baseMoney = numberToMoney(priceINR, 'INR');
  const converted = await play.convertRegionPrices(baseMoney);

  const configs = [{ regionCode: 'IN', price: baseMoney, availability: 'AVAILABLE' }];
  for (const [code, entry] of Object.entries(converted.convertedRegionPrices || {})) {
    if (code === 'IN') continue;
    configs.push({ regionCode: code, price: entry.price, availability: 'AVAILABLE' });
  }

  const patchBody = {
    packageName: product.packageName,
    productId: product.productId,
    purchaseOptions: product.purchaseOptions.map((opt) => {
      if (opt.purchaseOptionId !== buyOption.purchaseOptionId) return opt;
      return { ...opt, regionalPricingAndAvailabilityConfigs: configs };
    }),
  };

  const updated = await play.patchOneTimeProduct(productId, patchBody, {
    updateMask: 'purchaseOptions',
    regionsVersion,
    latencyTolerance: 'PRODUCT_UPDATE_LATENCY_TOLERANCE_LATENCY_TOLERANT',
  });

  const result = getPlayPriceNew(updated);
  return { productId, ...result, regionsUpdated: configs.length };
}

// ─── Verifying and crediting ─────────────────────────────────────────────────

function playFailure(error) {
  if (error instanceof play.PlayError) {
    if (error.code === 'not_configured') return new AppError(503, 'PURCHASES_UNAVAILABLE', 'Purchases are not available right now.');
    if (error.code === 'invalid_token') return null; // handled as a failed purchase
    logger.error({ err: error, code: error.code }, 'Google Play verification failed');
    return new AppError(502, 'PLAY_UNAVAILABLE', 'Could not reach Google Play. Your purchase is safe; try again shortly.');
  }
  return error;
}

async function markPurchase(id, fields) {
  const keys = Object.keys(fields);
  const { rows: [row] } = await query(
    `UPDATE purchases SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1 RETURNING *`,
    [id, ...keys.map((k) => fields[k])],
  );
  return row;
}

/** Adds the purchase's credits exactly once. Returns the updated purchase row. */
async function creditPurchase(purchaseId, playPurchase) {
  return withTransaction(async (client) => {
    const { rows: [p] } = await client.query('SELECT * FROM purchases WHERE id = $1 FOR UPDATE', [purchaseId]);
    if (p.status === 'credited' || p.status === 'revoked') return p;
    const wallet = await resolveWalletForUser(client, p.user_id);
    const { rows: [w] } = await client.query('SELECT * FROM wallets WHERE id = $1 FOR UPDATE', [wallet.id]);
    const before = w.free_balance + w.purchased_balance;
    // The ledger key play:<token> is unique, so a token can never add credits twice.
    const { rows: inserted } = await client.query(
      `INSERT INTO credit_transactions
         (wallet_id, transaction_type, credit_source, amount, free_delta, purchased_delta,
          balance_before, balance_after, reference_id, idempotency_key, description)
       VALUES ($1, 'CREDIT', 'CREDIT_PURCHASE', $2, 0, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
      [w.id, p.credits, before, before + p.credits, playPurchase?.orderId ?? p.order_id ?? p.id,
        `play:${p.purchase_token}`, `Bought ${p.credits} credits (${p.product_id})`],
    );
    if (inserted.length) {
      await client.query('UPDATE wallets SET purchased_balance = purchased_balance + $2, updated_at = now() WHERE id = $1', [w.id, p.credits]);
    }
    const { rows: [done] } = await client.query(
      `UPDATE purchases SET status = 'credited', credited_at = now(), wallet_id = $2, order_id = COALESCE($3, order_id),
              play_state = $4, error_code = NULL, error_message = NULL, updated_at = now()
        WHERE id = $1 RETURNING *`,
      [p.id, w.id, playPurchase?.orderId ?? null, playPurchase ? JSON.stringify(playPurchase) : p.play_state],
    );
    return done;
  });
}

/** Asks Google about a stored purchase and settles it (credit, pending or failed). */
async function settle(purchase) {
  let playPurchase;
  try {
    playPurchase = await play.getProductPurchase(purchase.product_id, purchase.purchase_token);
  } catch (error) {
    const mapped = playFailure(error);
    if (mapped) throw mapped;
    return markPurchase(purchase.id, { status: 'failed', error_code: 'INVALID_TOKEN', error_message: 'Google Play does not recognise this purchase.' });
  }
  const verdict = interpretPlayPurchase(playPurchase, purchase.user_id);
  if (verdict.state === 'purchased') return creditPurchase(purchase.id, playPurchase);
  if (verdict.state === 'pending') {
    return markPurchase(purchase.id, { status: 'pending', play_state: JSON.stringify(playPurchase), order_id: playPurchase.orderId ?? purchase.order_id });
  }
  return markPurchase(purchase.id, { status: 'failed', play_state: JSON.stringify(playPurchase), error_code: verdict.code, error_message: verdict.message });
}

/** Called by the app after Google Play reports a purchase. Safe to repeat. */
export async function verifyPurchase(userId, { productId, purchaseToken, orderId }) {
  const { rows: [pack] } = await query('SELECT * FROM credit_packages WHERE product_id = $1', [productId]);
  if (!pack) throw badRequest('Unknown product.', [{ field: 'productId', message: 'No plan uses this product ID.' }]);

  const { rows: [existing] } = await query('SELECT * FROM purchases WHERE purchase_token = $1', [purchaseToken]);
  if (existing && existing.user_id !== userId) throw conflict('This purchase belongs to another account.', 'PURCHASE_OTHER_ACCOUNT');
  if (existing && existing.product_id !== productId) throw conflict('This purchase is for a different product.', 'PURCHASE_PRODUCT_MISMATCH');

  let purchase = existing;
  if (!purchase) {
    const { rows: [row] } = await query(
      `INSERT INTO purchases (user_id, package_id, product_id, credits, purchase_token, order_id)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (purchase_token) DO UPDATE SET updated_at = now() RETURNING *`,
      [userId, pack.id, productId, pack.credits, purchaseToken, orderId ?? null],
    );
    purchase = row;
  }
  if (purchase.status !== 'credited' && purchase.status !== 'revoked') purchase = await settle(purchase);

  const { rows: [user] } = await query('SELECT kind, guest_session_id FROM users WHERE id = $1', [userId]);
  let wallet;
  if (user?.kind === 'guest' && user.guest_session_id) {
    ({ rows: [wallet] } = await query('SELECT * FROM wallets WHERE guest_session_id = $1', [user.guest_session_id]));
  } else {
    ({ rows: [wallet] } = await query('SELECT * FROM wallets WHERE user_id = $1', [userId]));
  }
  return { purchase: presentPurchase(purchase), wallet: wallet ? presentWallet(wallet) : null };
}

export async function listMyPurchases(userId, limit, offset) {
  const [list, count] = await Promise.all([
    query('SELECT * FROM purchases WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2 OFFSET $3', [userId, limit, offset]),
    query('SELECT count(*)::int AS total FROM purchases WHERE user_id = $1', [userId]),
  ]);
  return { purchases: list.rows.map(presentPurchase), total: count.rows[0].total };
}

// ─── Admin: purchases ────────────────────────────────────────────────────────

const adminSelect = `
  SELECT x.*, u.email, p.package_name
    FROM purchases x LEFT JOIN users u ON u.id = x.user_id LEFT JOIN credit_packages p ON p.id = x.package_id`;

export async function adminListPurchases({ status, search, page, limit }) {
  const where = [];
  const params = [];
  if (status !== 'all') { params.push(status); where.push(`x.status = $${params.length}`); }
  if (search) { params.push(`%${search}%`); where.push(`(u.email ILIKE $${params.length} OR x.order_id ILIKE $${params.length} OR x.product_id ILIKE $${params.length})`); }
  const filter = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const [list, count, summary] = await Promise.all([
    query(`${adminSelect} ${filter} ORDER BY x.created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, limit, (page - 1) * limit]),
    query(`SELECT count(*)::int AS total FROM purchases x LEFT JOIN users u ON u.id = x.user_id ${filter}`, params),
    query(`SELECT status, count(*)::int AS n, COALESCE(sum(credits), 0)::int AS credits FROM purchases GROUP BY status`),
  ]);
  const totals = { pending: { n: 0, credits: 0 }, credited: { n: 0, credits: 0 }, failed: { n: 0, credits: 0 }, revoked: { n: 0, credits: 0 } };
  for (const r of summary.rows) totals[r.status] = { n: r.n, credits: r.credits };
  return { purchases: list.rows.map(presentAdminPurchase), total: count.rows[0].total, totals };
}

async function adminPurchase(id) {
  const { rows: [row] } = await query(`${adminSelect} WHERE x.id = $1`, [id]);
  if (!row) throw notFound('Purchase not found.');
  return row;
}

/** Re-asks Google about a pending or failed purchase and credits it if it is now paid. */
export async function adminRecheck(id) {
  const row = await adminPurchase(id);
  if (row.status === 'credited' || row.status === 'revoked') return presentAdminPurchase(row);
  await settle(row);
  return presentAdminPurchase(await adminPurchase(id));
}

/**
 * Takes back a purchase's credits (refund, chargeback, abuse). Removes purchased credits
 * first, then free ones, never below zero; the shortfall is recorded in the note.
 */
export async function revokePurchase(id, note, { auto = false } = {}) {
  return withTransaction(async (client) => {
    const { rows: [p] } = await client.query('SELECT * FROM purchases WHERE id = $1 FOR UPDATE', [id]);
    if (!p) throw notFound('Purchase not found.');
    if (p.status === 'revoked') return { purchase: p, removed: 0, shortfall: 0 };
    if (p.status !== 'credited') {
      const { rows: [row] } = await client.query(
        `UPDATE purchases SET status = 'revoked', revoked_at = now(), admin_note = COALESCE($2, admin_note), updated_at = now() WHERE id = $1 RETURNING *`,
        [id, note]);
      return { purchase: row, removed: 0, shortfall: 0 };
    }
    const { rows: [w] } = await client.query('SELECT * FROM wallets WHERE id = $1 FOR UPDATE', [p.wallet_id]);
    const split = reversalSplit(w, p.credits);
    if (split.total > 0) {
      const before = w.free_balance + w.purchased_balance;
      await client.query(
        `INSERT INTO credit_transactions
           (wallet_id, transaction_type, credit_source, amount, free_delta, purchased_delta,
            balance_before, balance_after, reference_id, idempotency_key, description)
         VALUES ($1, 'DEBIT', 'PURCHASE_REVERSAL', $2, $3, $4, $5, $6, $7, $8, $9)`,
        [w.id, split.total, -split.fromFree, -split.fromPurchased, before, before - split.total, p.order_id ?? p.id,
          `play-revoke:${p.purchase_token}`, auto ? 'Purchase refunded by Google Play' : 'Purchase reversed by admin'],
      );
      await client.query(
        'UPDATE wallets SET free_balance = free_balance - $2, purchased_balance = purchased_balance - $3, updated_at = now() WHERE id = $1',
        [w.id, split.fromFree, split.fromPurchased]);
    }
    const shortfallNote = split.shortfall > 0 ? `${split.shortfall} credits were already spent and could not be taken back.` : null;
    const fullNote = [note, shortfallNote].filter(Boolean).join(' ') || null;
    const { rows: [row] } = await client.query(
      `UPDATE purchases SET status = 'revoked', revoked_at = now(), revoked_credits = $2,
              admin_note = COALESCE($3, admin_note), updated_at = now() WHERE id = $1 RETURNING *`,
      [id, split.total, fullNote]);
    return { purchase: row, removed: split.total, shortfall: split.shortfall };
  });
}

export async function adminRevoke(id, note) {
  const result = await revokePurchase(id, note);
  return { purchase: presentAdminPurchase(await adminPurchase(id)), removed: result.removed, shortfall: result.shortfall };
}

/**
 * Finds purchases Google refunded or charged back since the last sync and reverses them.
 * Runs from the admin panel and on a timer.
 */
export async function syncVoidedPurchases() {
  const since = (await getSetting('play_voided_sync'))?.lastMillis;
  // Google keeps 30 days and rejects a start even a second older, so stay a day inside it.
  const floor = Date.now() - 29 * 24 * 3600 * 1000;
  const start = Math.max(Number(since) || floor, floor);
  const voided = await play.listVoidedPurchases(start);
  let revoked = 0;
  for (const v of voided) {
    const { rows: [p] } = await query(`SELECT id FROM purchases WHERE purchase_token = $1 AND status <> 'revoked'`, [v.purchaseToken]);
    if (!p) continue;
    await revokePurchase(p.id, `Google Play voided this purchase (reason ${v.voidedReason ?? '?'}).`, { auto: true });
    revoked += 1;
  }
  await query(
    `INSERT INTO app_settings (setting_key, setting_value) VALUES ('play_voided_sync', $1)
     ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_at = now()`,
    [JSON.stringify({ lastMillis: Date.now(), checked: voided.length, revoked })]);
  return { checked: voided.length, revoked };
}

/** Rechecks currently unresolved purchases against Google Play on demand. */
export async function recheckOutstandingPurchases(limit = 100) {
  const { rows } = await query(
    `SELECT id FROM purchases WHERE status IN ('pending', 'failed') ORDER BY updated_at ASC LIMIT $1`,
    [limit],
  );
  const results = { checked: 0, credited: 0, pending: 0, failed: 0 };
  for (const row of rows) {
    try {
      const purchase = await adminRecheck(row.id);
      results.checked += 1;
      results[purchase.status] = (results[purchase.status] || 0) + 1;
    } catch (error) {
      results.checked += 1;
      results.failed += 1;
    }
  }
  return results;
}

/** Background refund sync every 6 hours when Google Play is configured. */
export function startVoidedSync() {
  if (!play.isPlayConfigured()) return null;
  const run = () => syncVoidedPurchases()
    .then((r) => { if (r.revoked) logger.info(r, 'Synced voided Google Play purchases'); })
    .catch((error) => logger.warn({ err: error }, 'Voided purchase sync failed'));
  const timer = setInterval(run, 6 * 3600 * 1000);
  timer.unref?.();
  setTimeout(run, 60_000).unref?.();
  return timer;
}
