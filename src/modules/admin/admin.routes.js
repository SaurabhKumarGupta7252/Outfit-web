import { Router } from 'express';
import { z } from 'zod';
import { query, withTransaction } from '../../db/index.js';
import { requireAdmin } from '../../middleware/require-auth.js';
import { validate } from '../../middleware/validate.js';
import { badRequest, conflict, notFound } from '../../utils/errors.js';
import { offsetOf, pageMeta, paginationQuery } from '../../utils/pagination.js';
import { ok } from '../../utils/respond.js';
import { presentCategory } from '../categories/categories.routes.js';
import { garmentTypes } from '../templates/templates.routes.js';
import { presentTemplate } from '../templates/templates.service.js';
import { presentWallet, ensureUserWallet } from '../wallet/wallet.service.js';
import { parseBulkUpload } from './admin.upload.js';
import { adminBannersRouter } from '../banners/banners.routes.js';
import * as purchases from '../purchases/purchases.service.js';
import { adminReportsRouter } from '../reports/reports.routes.js';
import { bulkUploadTemplates, getCategoryTree, getTemplatesForCategory, uploadTemplatesToCategory } from './admin.service.js';
import { fetchImageBytes, storeBuffer } from '../images/images.service.js';
import { hashPassword } from '../../security/password.js';
import { getSetting } from '../../services/settings.js';

const idParams = z.object({ id: z.string().uuid() });
const httpsUrl = z.string().url().max(2048).startsWith('https://');

const categoryFields = {
  name: z.string().trim().min(1).max(80),
  slug: z.string().trim().toLowerCase().regex(/^[a-z0-9]+(?:--?[a-z0-9]+)*$/).max(80),
  description: z.string().trim().max(500).nullable().optional(),
  imageUrl: z.string().max(2048).nullable().optional(),
  displayOrder: z.number().int().min(0).max(100000).optional(),
  isActive: z.boolean().optional(),
  parentId: z.string().uuid().nullable().optional(),
};
const templateFields = {
  categoryId: z.string().uuid(),
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(1000).nullable().optional(),
  previewImageUrl: httpsUrl.nullable().optional(),
  garmentImagePath: z.string().trim().min(1).max(2048).nullable().optional(),
  garmentType: z.enum(garmentTypes).optional(),
  isFeatured: z.boolean().optional(),
  isPremium: z.boolean().optional(),
  isActive: z.boolean().optional(),
  displayOrder: z.number().int().min(0).max(100000).optional(),
};

const columns = {
  name: 'name', slug: 'slug', description: 'description', imageUrl: 'image_url',
  displayOrder: 'display_order', isActive: 'is_active', categoryId: 'category_id',
  previewImageUrl: 'preview_image_url', garmentImagePath: 'garment_image_path',
  garmentType: 'garment_type', isFeatured: 'is_featured', isPremium: 'is_premium', parentId: 'parent_id',
};

function assignments(body) {
  const entries = Object.entries(body).filter(([, value]) => value !== undefined);
  if (!entries.length) throw badRequest('Nothing to update.');
  return { cols: entries.map(([key]) => columns[key]), values: entries.map(([, value]) => value) };
}

async function run(statement, params) {
  try {
    return await query(statement, params);
  } catch (error) {
    if (error.code === '23505') throw conflict('A record with this slug already exists.');
    if (error.code === '23503') throw badRequest('The referenced category does not exist.');
    throw error;
  }
}

const adminRouter = Router();
adminRouter.use(requireAdmin);

// ─── Credit plans (Google Play in-app products) and purchases ────────────────
const uuidParams = z.object({ id: z.string().uuid() });

adminRouter.get('/credit-packs', async (_req, res) => {
  ok(res, { packs: await purchases.adminListPacks() });
});
adminRouter.post('/credit-packs', validate({ body: z.object(purchases.packFields).strict() }), async (req, res) => {
  ok(res, { pack: await purchases.createPack(req.valid.body) }, { status: 201 });
});
adminRouter.patch('/credit-packs/:id', validate({ params: uuidParams, body: z.object(purchases.packFields).partial().strict() }), async (req, res) => {
  ok(res, { pack: await purchases.updatePack(req.valid.params.id, req.valid.body) });
});
adminRouter.delete('/credit-packs/:id', validate({ params: uuidParams }), async (req, res) => {
  await purchases.deletePack(req.valid.params.id);
  ok(res, { deleted: true });
});

adminRouter.get('/credit-packs/:id/play-price', validate({ params: uuidParams }), async (req, res) => {
  const { rows: [pack] } = await query('SELECT product_id FROM credit_packages WHERE id = $1', [req.valid.params.id]);
  if (!pack) return ok(res, { error: 'Plan not found.' }, { status: 404 });
  try {
    ok(res, await purchases.getPlayPrice(pack.product_id));
  } catch (err) {
    const s = err.status && err.status >= 400 && err.status < 500 && err.status !== 401 && err.status !== 403 ? err.status : 502;
    ok(res, { error: err.message, code: err.code || 'play_error' }, { status: s });
  }
});

adminRouter.patch('/credit-packs/:id/play-price', validate({
  params: uuidParams,
  body: z.object({ priceINR: z.number().min(1).max(100000) }).strict(),
}), async (req, res) => {
  const { rows: [pack] } = await query('SELECT product_id FROM credit_packages WHERE id = $1', [req.valid.params.id]);
  if (!pack) return ok(res, { error: 'Plan not found.' }, { status: 404 });
  try {
    ok(res, await purchases.updatePlayPrice(pack.product_id, req.valid.body.priceINR));
  } catch (err) {
    const s = err.status && err.status >= 400 && err.status < 500 && err.status !== 401 && err.status !== 403 ? err.status : 502;
    ok(res, { error: err.message, code: err.code || 'play_error' }, { status: s });
  }
});

adminRouter.get('/purchases', validate({ query: purchases.adminPurchaseQuery }), async (req, res) => {
  const q = req.valid.query;
  const result = await purchases.adminListPurchases(q);
  ok(res, { purchases: result.purchases, totals: result.totals }, { meta: pageMeta(q, result.total) });
});
adminRouter.post('/purchases/sync-refunds', async (_req, res) => {
  ok(res, await purchases.syncVoidedPurchases());
});
adminRouter.post('/purchases/:id/recheck', validate({ params: uuidParams }), async (req, res) => {
  ok(res, { purchase: await purchases.adminRecheck(req.valid.params.id) });
});
adminRouter.post('/purchases/:id/revoke', validate({
  params: uuidParams,
  body: z.object({ note: z.string().trim().max(500).optional() }).strict(),
}), async (req, res) => {
  ok(res, await purchases.adminRevoke(req.valid.params.id, req.valid.body.note || null));
});

// ─── Home banners (four slots on the app's home screen) ──────────────────────
adminRouter.use('/home-banners', adminBannersRouter);

// ─── Reports on generated looks ──────────────────────────────────────────────
adminRouter.use('/reports', adminReportsRouter);

// ─── Categories ──────────────────────────────────────────────────────────────

adminRouter.post('/categories', validate({ body: z.object(categoryFields).strict() }), async (req, res) => {
  const { cols, values } = assignments(req.valid.body);
  const { rows } = await run(
    `INSERT INTO categories (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
    values,
  );
  ok(res, { category: presentCategory(rows[0]) }, { status: 201 });
});

adminRouter.patch('/categories/:id', validate({ params: idParams, body: z.object(categoryFields).partial().strict() }), async (req, res) => {
  const { cols, values } = assignments(req.valid.body);
  const { rows } = await run(
    `UPDATE categories SET ${cols.map((col, i) => `${col} = $${i + 2}`).join(', ')} WHERE id = $1 RETURNING *`,
    [req.valid.params.id, ...values],
  );
  if (!rows[0]) throw notFound('Category not found.');
  ok(res, { category: presentCategory(rows[0]) });
});

adminRouter.delete('/categories/:id', validate({ params: idParams }), async (req, res) => {
  const { rows } = await query(
    'UPDATE categories SET is_active = false WHERE id = $1 RETURNING id',
    [req.valid.params.id],
  );
  if (!rows[0]) throw notFound('Category not found.');
  await query('UPDATE categories SET is_active = false WHERE parent_id = $1', [req.valid.params.id]);
  ok(res, { deleted: true });
});

// Hard delete — permanently removes the category, all its children, and all their templates/images.
adminRouter.delete('/categories/:id/purge', validate({ params: idParams }), async (req, res) => {
  const { id } = req.valid.params;

  const result = await withTransaction(async (client) => {
    const { rows: [cat] } = await client.query('SELECT id, name FROM categories WHERE id = $1', [id]);
    if (!cat) throw notFound('Category not found.');

    // Collect the category and all its children
    const { rows: children } = await client.query('SELECT id FROM categories WHERE parent_id = $1', [id]);
    const allIds = [id, ...children.map((c) => c.id)];
    const placeholders = allIds.map((_, i) => `$${i + 1}`).join(', ');

    // Count what will be deleted (for the response)
    const { rows: [counts] } = await client.query(
      `SELECT count(*)::int AS templates FROM templates WHERE category_id IN (${placeholders})`,
      allIds,
    );

    // Delete templates first (RESTRICT constraint); template_images cascade from templates
    await client.query(`DELETE FROM templates WHERE category_id IN (${placeholders})`, allIds);
    // Delete children, then parent (parent_id SET NULL but children already gone)
    await client.query(`DELETE FROM categories WHERE id IN (${placeholders})`, allIds);

    return { categoriesDeleted: allIds.length, templatesDeleted: counts.templates };
  });

  ok(res, { purged: true, ...result });
});

// Marks every visible template in a category (and its subcategories) premium or not.
adminRouter.patch('/categories/:id/premium', validate({
  params: idParams,
  body: z.object({ isPremium: z.boolean() }).strict(),
}), async (req, res) => {
  const { id } = req.valid.params;
  const { rows: [cat] } = await query('SELECT id FROM categories WHERE id = $1', [id]);
  if (!cat) throw notFound('Category not found.');
  const { rowCount } = await query(
    `UPDATE templates SET is_premium = $2, updated_at = now()
      WHERE is_active AND (category_id = $1 OR category_id IN (SELECT id FROM categories WHERE parent_id = $1))`,
    [id, req.valid.body.isPremium],
  );
  ok(res, { updated: rowCount, isPremium: req.valid.body.isPremium });
});

// Upload icon image for a category
adminRouter.post('/categories/:id/icon', validate({ params: idParams }), parseBulkUpload, async (req, res) => {
  const files = req.files;
  if (!files?.length) throw badRequest('No image file provided.');
  const file = files[0];

  const { rows: [cat] } = await query('SELECT id FROM categories WHERE id = $1 AND is_active', [req.valid.params.id]);
  if (!cat) throw notFound('Category not found.');

  const stored = await storeBuffer(file.buffer, 'category-icon');

  const { rows: [img] } = await query(
    `INSERT INTO template_images (template_id, category_id, public_id, format, bytes, mime_type, width, height, kind)
     VALUES (NULL, $1, $2, $3, $4, $5, $6, $7, 'preview')
     RETURNING id`,
    [req.valid.params.id, stored.public_id, stored.format, stored.bytes,
      file.mimetype, stored.width ?? null, stored.height ?? null],
  );

  const iconUrl = `/api/v1/template-images/${img.id}/content`;
  await query('UPDATE categories SET image_url = $1 WHERE id = $2', [iconUrl, req.valid.params.id]);

  ok(res, { imageUrl: iconUrl });
});

// ─── Templates ───────────────────────────────────────────────────────────────

adminRouter.get('/templates', validate({ query: z.object(paginationQuery) }), async (req, res) => {
  const page = req.valid.query;
  const [list, count] = await Promise.all([
    query(
      `SELECT t.*, c.name AS category_name FROM templates t JOIN categories c ON c.id = t.category_id
        ORDER BY t.created_at DESC LIMIT $1 OFFSET $2`,
      [page.limit, offsetOf(page)],
    ),
    query('SELECT count(*)::int AS total FROM templates'),
  ]);
  ok(res, { templates: list.rows.map((row) => presentTemplate(row, { admin: true })) }, { meta: pageMeta(page, count.rows[0].total) });
});

adminRouter.post('/templates', validate({ body: z.object(templateFields).strict() }), async (req, res) => {
  const { cols, values } = assignments(req.valid.body);
  const { rows } = await run(
    `INSERT INTO templates (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
    values,
  );
  ok(res, { template: presentTemplate(rows[0], { admin: true }) }, { status: 201 });
});

adminRouter.patch('/templates/:id', validate({ params: idParams, body: z.object(templateFields).partial().strict() }), async (req, res) => {
  const { cols, values } = assignments(req.valid.body);
  const { rows } = await run(
    `UPDATE templates SET ${cols.map((col, i) => `${col} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1 RETURNING *`,
    [req.valid.params.id, ...values],
  );
  if (!rows[0]) throw notFound('Template not found.');
  ok(res, { template: presentTemplate(rows[0], { admin: true }) });
});

adminRouter.delete('/templates/:id', validate({ params: idParams }), async (req, res) => {
  const { rows } = await query(
    'UPDATE templates SET is_active = false, updated_at = now() WHERE id = $1 RETURNING id',
    [req.valid.params.id],
  );
  if (!rows[0]) throw notFound('Template not found.');
  ok(res, { deleted: true });
});

// ─── Bulk Upload ─────────────────────────────────────────────────────────────

adminRouter.post('/templates/bulk-upload', parseBulkUpload, async (req, res) => {
  if (!req.files || !req.files.length) {
    throw badRequest('No files uploaded. Use the "images" field with folder structure.');
  }
  // Override originalname with actual paths (browsers strip directories from filenames)
  if (req.body.paths) {
    try {
      const paths = JSON.parse(req.body.paths);
      req.files.forEach((f, i) => {
        if (paths[i]) f.originalname = paths[i];
      });
    } catch { /* ignore */ }
  }
  const result = await bulkUploadTemplates(req.files);
  ok(res, result, { status: 201 });
});

// ─── Category Tree (for admin panel) ─────────────────────────────────────────

adminRouter.get('/category-tree', async (_req, res) => {
  const tree = await getCategoryTree();
  ok(res, { categories: tree });
});

// All categories including inactive (for management view)
adminRouter.get('/categories-all', async (_req, res) => {
  const { rows } = await query(
    `SELECT c.*,
       p.name AS parent_name,
       (SELECT count(*)::int FROM templates t WHERE t.category_id = c.id) AS template_count
     FROM categories c
     LEFT JOIN categories p ON p.id = c.parent_id
     ORDER BY COALESCE(p.name, c.name), c.parent_id NULLS FIRST, c.display_order, c.name`,
  );
  ok(res, { categories: rows });
});

// ─── Category templates (for admin panel) ─────────────────────────────────────

adminRouter.get('/categories/:id/templates', validate({ params: idParams, query: z.object(paginationQuery) }), async (req, res) => {
  const { page, limit } = req.valid.query;
  const result = await getTemplatesForCategory(req.valid.params.id, limit, offsetOf({ page, limit }));
  ok(res, result, { meta: pageMeta({ page, limit }, result.total) });
});

// ─── Upload templates to a specific category ─────────────────────────────────

adminRouter.post('/categories/:id/upload-templates', validate({ params: idParams }), parseBulkUpload, async (req, res) => {
  if (!req.files || !req.files.length) {
    throw badRequest('No files uploaded. Use the "images" field.');
  }
  // subfolder field = frontend grouped by subfolder and sends name explicitly
  const subfolder = req.body?.subfolder || null;
  const result = await uploadTemplatesToCategory(req.valid.params.id, req.files, subfolder);
  ok(res, result, { status: 201 });
});

// ─── Wallets ─────────────────────────────────────────────────────────────────

adminRouter.get('/wallets', validate({ query: z.object(paginationQuery) }), async (req, res) => {
  const page = req.valid.query;
  const [list, count] = await Promise.all([
    query(
      `SELECT w.*, u.email FROM wallets w LEFT JOIN users u ON u.id = w.user_id
        ORDER BY w.updated_at DESC LIMIT $1 OFFSET $2`,
      [page.limit, offsetOf(page)],
    ),
    query('SELECT count(*)::int AS total FROM wallets'),
  ]);
  ok(res, {
    wallets: list.rows.map((row) => ({ ...presentWallet(row), userId: row.user_id, email: row.email, guestSessionId: row.guest_session_id })),
  }, { meta: pageMeta(page, count.rows[0].total) });
});

// ─── User generation history (admin) ─────────────────────────────────────────

adminRouter.get('/users/:id/generations', validate({
  params: z.object({ id: z.coerce.number().int().positive() }),
  query: z.object({ ...paginationQuery, status: z.string().optional() }),
}), async (req, res) => {
  const { id } = req.valid.params;
  const { status, ...page } = req.valid.query;
  const params = [id];
  let filter = '';
  if (status) { params.push(status); filter = ` AND g.status = $${params.length}`; }
  const [list, count] = await Promise.all([
    query(
      `SELECT g.*, t.name AS template_name, t.preview_image_url AS template_preview_url
         FROM generations g JOIN templates t ON t.id = g.template_id
        WHERE g.user_id = $1${filter}
        ORDER BY g.created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, page.limit, offsetOf(page)],
    ),
    query(`SELECT count(*)::int AS total FROM generations g WHERE g.user_id = $1${filter}`, params),
  ]);
  ok(res, {
    generations: list.rows.map((g) => ({
      id: g.id,
      status: g.status,
      adminHidden: g.admin_hidden,
      adminHiddenReason: g.admin_hidden_reason,
      templateName: g.template_name,
      templatePreviewUrl: g.template_preview_url,
      outputImageId: g.output_image_id,
      outputUrl: g.output_image_id ? `/api/v1/admin/images/${g.output_image_id}/content` : null,
      creditsCharged: g.application_credits,
      createdAt: g.created_at,
      completedAt: g.completed_at,
    })),
  }, { meta: pageMeta(page, count.rows[0].total) });
});

adminRouter.patch('/generations/:id', validate({
  params: z.object({ id: z.string().uuid() }),
  body: z.object({
    adminHidden: z.boolean(),
    reason: z.string().trim().max(200).optional(),
  }).strict(),
}), async (req, res) => {
  const { id } = req.valid.params;
  const { adminHidden, reason } = req.valid.body;
  const { rows: [row] } = await query(
    `UPDATE generations
        SET admin_hidden = $2,
            admin_hidden_at = CASE WHEN $2 THEN now() ELSE NULL END,
            admin_hidden_reason = $3,
            updated_at = now()
      WHERE id = $1 RETURNING id, admin_hidden`,
    [id, adminHidden, reason ?? null],
  );
  if (!row) throw notFound('Generation not found.');
  ok(res, { id: row.id, adminHidden: row.admin_hidden });
});

adminRouter.delete('/generations/:id', validate({
  params: z.object({ id: z.string().uuid() }),
}), async (req, res) => {
  const { id } = req.valid.params;
  await withTransaction(async (client) => {
    const { rows: [gen] } = await client.query('SELECT output_image_id, uploaded_image_id FROM generations WHERE id = $1', [id]);
    if (!gen) throw notFound('Generation not found.');
    // Null out image references before deleting (SET NULL FK) then delete the generation
    await client.query('UPDATE generations SET output_image_id = NULL, uploaded_image_id = NULL WHERE id = $1', [id]);
    await client.query('DELETE FROM generations WHERE id = $1', [id]);
    // Soft-delete the output image record if it exists
    if (gen.output_image_id) {
      await client.query('UPDATE images SET deleted_at = now() WHERE id = $1', [gen.output_image_id]);
    }
  });
  ok(res, { deleted: true });
});

// ─── Generations ─────────────────────────────────────────────────────────────

const generationsQuery = z.object({
  ...paginationQuery,
  status: z.enum(['PENDING', 'RESERVED', 'SUBMITTED', 'PROCESSING', 'COMPLETED', 'FAILED', 'REFUNDED']).optional(),
});

adminRouter.get('/generations', validate({ query: generationsQuery }), async (req, res) => {
  const { status, ...page } = req.valid.query;
  const params = status ? [status] : [];
  const filter = status ? 'WHERE g.status = $1' : '';
  const [list, count] = await Promise.all([
    query(
      `SELECT g.*, u.email, t.name AS template_name FROM generations g
         LEFT JOIN users u ON u.id = g.user_id JOIN templates t ON t.id = g.template_id
        ${filter} ORDER BY g.created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, page.limit, offsetOf(page)],
    ),
    query(`SELECT count(*)::int AS total FROM generations g ${filter}`, params),
  ]);
  ok(res, {
    generations: list.rows.map((row) => ({
      id: row.id,
      status: row.status,
      userId: row.user_id,
      email: row.email,
      guestSessionId: row.guest_session_id,
      templateId: row.template_id,
      templateName: row.template_name,
      applicationCredits: row.application_credits,
      provider: row.provider,
      providerProjectId: row.provider_project_id,
      providerCredits: row.provider_credits,
      errorCode: row.error_code,
      errorMessage: row.error_message,
      createdAt: row.created_at,
      submittedAt: row.submitted_at,
      completedAt: row.completed_at,
    })),
  }, { meta: pageMeta(page, count.rows[0].total) });
});

// ─── Images (admin proxy — bypasses ownership check) ─────────────────────────

adminRouter.get('/images/:id/content', validate({ params: z.object({ id: z.coerce.number().int().positive() }) }), async (req, res) => {
  const { rows: [image] } = await query('SELECT * FROM images WHERE id = $1 AND deleted_at IS NULL', [req.valid.params.id]);
  if (!image) throw notFound('Image not found.');
  const content = await fetchImageBytes(image);
  res.set({
    'Content-Type': content.contentType,
    'Cache-Control': 'private, max-age=300',
    'X-Content-Type-Options': 'nosniff',
  });
  res.status(200).send(content.body);
});

// ─── Free-credit bulk grant controls ─────────────────────────────────────────

// How many installations haven't claimed free credits yet, and how many have an active wallet.
adminRouter.get('/unclaimed-preview', async (_req, res) => {
  const { rows: [row] } = await query(`
    SELECT
      count(*)::int                                                             AS total,
      count(gs.id)::int                                                        AS with_wallet
    FROM device_installations di
    LEFT JOIN guest_sessions gs ON gs.installation_id = di.id AND gs.status = 'active'
    LEFT JOIN wallets         w  ON w.guest_session_id = gs.id
    WHERE di.free_credit_claimed = false
  `);
  ok(res, { unclaimedCount: row.total, withWalletCount: row.with_wallet });
});

// Grant the current free_credits amount to every unclaimed installation that already has a
// wallet (i.e. the user opened the app at least once). Installations with no wallet are left
// unclaimed so the normal sign-in flow grants credits when they first open.
adminRouter.post('/grant-unclaimed', async (_req, res) => {
  const { amount } = await getSetting('free_credits');
  if (amount <= 0) throw badRequest('Set free_credits > 0 before granting.');

  const { rows } = await withTransaction(async (client) => {
    const { rows: granted } = await client.query(`
      WITH targets AS (
        SELECT di.id AS install_id, w.id AS wallet_id,
               (w.free_balance + w.purchased_balance) AS bal
          FROM device_installations di
          JOIN guest_sessions gs ON gs.installation_id = di.id AND gs.status = 'active'
          JOIN wallets         w  ON w.guest_session_id = gs.id
         WHERE di.free_credit_claimed = false
           FOR UPDATE OF di
      ),
      mark_claimed AS (
        UPDATE device_installations
           SET free_credit_claimed = true, free_credit_claimed_at = now()
         WHERE id IN (SELECT install_id FROM targets)
      ),
      update_wallets AS (
        UPDATE wallets
           SET free_balance = free_balance + $1, updated_at = now()
         WHERE id IN (SELECT wallet_id FROM targets)
      )
      INSERT INTO credit_transactions
        (wallet_id, transaction_type, credit_source, amount,
         free_delta, purchased_delta, balance_before, balance_after,
         idempotency_key, description)
      SELECT wallet_id, 'CREDIT', 'FREE_CREDIT', $1,
             $1, 0, bal, bal + $1,
             'bulk-grant:' || wallet_id::text,
             'Admin bulk grant to existing users'
        FROM targets
      ON CONFLICT (idempotency_key) DO NOTHING
      RETURNING wallet_id
    `, [amount]);
    return granted;
  });

  ok(res, { granted: rows.length, amount });
});

// Mark all unclaimed installations as claimed without granting any credits.
// After this only brand-new installs will receive free credits.
adminRouter.post('/skip-unclaimed', async (_req, res) => {
  const { rows: [{ skipped }] } = await query(`
    WITH updated AS (
      UPDATE device_installations
         SET free_credit_claimed = true, free_credit_claimed_at = now()
       WHERE free_credit_claimed = false
      RETURNING id
    )
    SELECT count(*)::int AS skipped FROM updated
  `);
  ok(res, { skipped });
});

// ─── Magic Hour account ─────────────────────────────────────────────────────

adminRouter.get('/magic-hour-account', async (_req, res) => {
  try {
    const { getAccount } = await import('../../services/magic-hour.js');
    const account = await getAccount();
    ok(res, { account });
  } catch (err) {
    ok(res, { error: err.message, code: err.code || 'magic_hour_error' });
  }
});

// ─── Settings ────────────────────────────────────────────────────────────────

const EDITABLE_SETTINGS = {
  free_credits: z.object({ amount: z.number().int().min(0).max(100000) }),
  generation_cost: z.object({ credits: z.number().int().min(1).max(10000) }),
  free_grant_limits: z.object({ maxGrantsPerIpPerDay: z.number().int().min(0).max(1000) }),
  app_version: z.object({
    minVersion: z.string().regex(/^\d+\.\d+\.\d+$/, 'Must be semver like 1.2.3'),
    latestVersion: z.string().regex(/^\d+\.\d+\.\d+$/, 'Must be semver like 1.2.3'),
  }),
  maintenance: z.object({
    enabled: z.boolean(),
    message: z.string().max(200).optional(),
  }),
};

adminRouter.get('/settings', async (_req, res) => {
  const { rows } = await query('SELECT setting_key, setting_value FROM app_settings');
  const stored = Object.fromEntries(rows.map((r) => [r.setting_key, r.setting_value]));
  const defaults = {
    free_credits: { amount: 25 }, generation_cost: { credits: 2 }, free_grant_limits: { maxGrantsPerIpPerDay: 3 },
    app_version: { minVersion: '1.0.0', latestVersion: '1.0.0' },
    maintenance: { enabled: false, message: 'We are upgrading. Back shortly.' },
  };
  const merged = Object.fromEntries(
    Object.keys(defaults).map((k) => [k, { ...defaults[k], ...stored[k] }]),
  );
  ok(res, { settings: merged });
});

adminRouter.patch('/settings/:key', validate({ params: z.object({ key: z.enum(Object.keys(EDITABLE_SETTINGS)) }) }), async (req, res) => {
  const { key } = req.valid.params;
  const schema = EDITABLE_SETTINGS[key];
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) throw badRequest(parsed.error.errors[0]?.message || 'Invalid value.');

  await query(
    `INSERT INTO app_settings (setting_key, setting_value)
     VALUES ($1, $2)
     ON CONFLICT (setting_key) DO UPDATE SET setting_value = $2, updated_at = now()`,
    [key, parsed.data],
  );
  const { clearSettingsCache } = await import('../../services/settings.js');
  clearSettingsCache();
  ok(res, { key, value: parsed.data });
});

// ─── Users ───────────────────────────────────────────────────────────────────

const userListQuery = z.object({
  ...paginationQuery,
  search: z.string().trim().max(200).optional(),
});

function presentAdminUser(row) {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    role: row.role,
    isActive: !row.deleted_at,
    emailVerified: row.email_verified,
    googleLinked: Boolean(row.google_sub),
    hasPassword: Boolean(row.password),
    createdAt: row.created_at,
    freeBalance: row.free_balance ?? 0,
    purchasedBalance: row.purchased_balance ?? 0,
    totalCredits: (row.free_balance ?? 0) + (row.purchased_balance ?? 0),
  };
}

adminRouter.get('/users', validate({ query: userListQuery }), async (req, res) => {
  const { search, ...page } = req.valid.query;
  const params = [];
  let filter = '';
  if (search) {
    params.push(`%${search}%`);
    filter = `WHERE u.email ILIKE $${params.length}`;
  }
  const [list, count] = await Promise.all([
    query(
      `SELECT u.*, w.free_balance, w.purchased_balance
         FROM users u LEFT JOIN wallets w ON w.user_id = u.id
        ${filter} ORDER BY u.created_at DESC
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, page.limit, offsetOf(page)],
    ),
    query(`SELECT count(*)::int AS total FROM users u ${filter}`, params),
  ]);
  ok(res, { users: list.rows.map(presentAdminUser) }, { meta: pageMeta(page, count.rows[0].total) });
});

adminRouter.get('/users/:id', validate({ params: z.object({ id: z.coerce.number().int().positive() }) }), async (req, res) => {
  const { rows: [row] } = await query(
    `SELECT u.*, w.free_balance, w.purchased_balance, w.id AS wallet_id
       FROM users u LEFT JOIN wallets w ON w.user_id = u.id
      WHERE u.id = $1`,
    [req.valid.params.id],
  );
  if (!row) throw notFound('User not found.');
  ok(res, { user: presentAdminUser(row) });
});

adminRouter.post('/users', validate({
  body: z.object({
    email: z.string().email().max(320).toLowerCase(),
    password: z.string().min(8).max(128),
    displayName: z.string().trim().max(80).optional(),
    grantFreeCredits: z.boolean().default(true),
  }).strict(),
}), async (req, res) => {
  const { email, password, displayName, grantFreeCredits } = req.valid.body;
  const passwordHash = await hashPassword(password);

  const result = await withTransaction(async (client) => {
    let user;
    try {
      ({ rows: [user] } = await client.query(
        `INSERT INTO users (email, password, display_name, email_verified)
         VALUES ($1, $2, $3, true) RETURNING *`,
        [email, passwordHash, displayName ?? null],
      ));
    } catch (err) {
      if (err.code === '23505') throw conflict('An account with this email already exists.', 'EMAIL_IN_USE');
      throw err;
    }

    const wallet = await ensureUserWallet(client, user.id);

    if (grantFreeCredits) {
      const { amount } = await getSetting('free_credits');
      if (amount > 0) {
        const idempKey = `admin-grant:${user.id}`;
        const { rows: [w] } = await client.query('SELECT free_balance, purchased_balance FROM wallets WHERE id = $1', [wallet.id]);
        const balanceBefore = w.free_balance + w.purchased_balance;
        await client.query(
          'UPDATE wallets SET free_balance = free_balance + $1, updated_at = now() WHERE id = $2',
          [amount, wallet.id],
        );
        await client.query(
          `INSERT INTO credit_transactions
             (wallet_id, transaction_type, credit_source, amount, free_delta, purchased_delta,
              balance_before, balance_after, idempotency_key, description)
           VALUES ($1, 'CREDIT', 'FREE_CREDIT', $2, $2, 0, $3, $4, $5, 'Admin-created welcome credits')`,
          [wallet.id, amount, balanceBefore, balanceBefore + amount, idempKey],
        );
      }
    }

    const { rows: [freshWallet] } = await client.query('SELECT * FROM wallets WHERE id = $1', [wallet.id]);
    return { user, wallet: freshWallet };
  });

  ok(res, {
    user: presentAdminUser({ ...result.user, free_balance: result.wallet.free_balance, purchased_balance: result.wallet.purchased_balance }),
  }, { status: 201 });
});

adminRouter.patch('/users/:id', validate({
  params: z.object({ id: z.coerce.number().int().positive() }),
  body: z.object({
    email: z.string().email().max(320).toLowerCase().optional(),
    password: z.string().min(8).max(128).optional(),
    displayName: z.string().trim().max(80).nullable().optional(),
    role: z.enum(['user', 'admin']).optional(),
    isActive: z.boolean().optional(),
  }).strict(),
}), async (req, res) => {
  const { id } = req.valid.params;
  const { email, password, displayName, role, isActive } = req.valid.body;

  const sets = [];
  const vals = [id];

  if (email !== undefined) { vals.push(email); sets.push(`email = $${vals.length}`); }
  if (password !== undefined) { const h = await hashPassword(password); vals.push(h); sets.push(`password = $${vals.length}`); }
  if (displayName !== undefined) { vals.push(displayName); sets.push(`display_name = $${vals.length}`); }
  if (role !== undefined) { vals.push(role); sets.push(`role = $${vals.length}`); }
  if (isActive !== undefined) {
    sets.push(isActive ? 'deleted_at = NULL' : `deleted_at = COALESCE(deleted_at, now())`);
  }

  if (!sets.length) throw badRequest('Nothing to update.');

  let rows;
  try {
    ({ rows } = await query(
      `UPDATE users SET ${sets.join(', ')}, updated_at = now() WHERE id = $1 RETURNING *`,
      vals,
    ));
  } catch (err) {
    if (err.code === '23505') throw conflict('An account with this email already exists.', 'EMAIL_IN_USE');
    throw err;
  }
  if (!rows[0]) throw notFound('User not found.');

  const { rows: [wallet] } = await query('SELECT * FROM wallets WHERE user_id = $1', [id]);
  ok(res, { user: presentAdminUser({ ...rows[0], free_balance: wallet?.free_balance ?? 0, purchased_balance: wallet?.purchased_balance ?? 0 }) });
});

adminRouter.post('/users/:id/adjust-credits', validate({
  params: z.object({ id: z.coerce.number().int().positive() }),
  body: z.object({
    amount: z.number().int().min(-100000).max(100000),
    creditType: z.enum(['free', 'purchased']).default('free'),
    description: z.string().trim().max(200).default('Admin adjustment'),
  }).strict(),
}), async (req, res) => {
  const { id } = req.valid.params;
  const { amount, creditType, description } = req.valid.body;
  if (amount === 0) throw badRequest('Amount must be non-zero.');

  await withTransaction(async (client) => {
    const { rows: [user] } = await client.query('SELECT id FROM users WHERE id = $1 AND deleted_at IS NULL', [id]);
    if (!user) throw notFound('User not found.');

    const wallet = await ensureUserWallet(client, id);
    const { rows: [w] } = await client.query('SELECT free_balance, purchased_balance FROM wallets WHERE id = $1 FOR UPDATE', [wallet.id]);
    const balanceBefore = w.free_balance + w.purchased_balance;
    const balanceAfter = balanceBefore + amount;
    if (balanceAfter < 0) throw badRequest('Adjustment would result in negative balance.');

    const col = creditType === 'free' ? 'free_balance' : 'purchased_balance';
    const freeDelta = creditType === 'free' ? amount : 0;
    const purchasedDelta = creditType === 'purchased' ? amount : 0;
    const txType = amount > 0 ? 'CREDIT' : 'DEBIT';
    const source = amount > 0 ? 'FREE_CREDIT' : 'GENERATION_DEBIT';

    await client.query(
      `UPDATE wallets SET ${col} = ${col} + $1, updated_at = now() WHERE id = $2`,
      [amount, wallet.id],
    );
    await client.query(
      `INSERT INTO credit_transactions
         (wallet_id, transaction_type, credit_source, amount, free_delta, purchased_delta,
          balance_before, balance_after, idempotency_key, description)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [wallet.id, txType, source, Math.abs(amount), freeDelta, purchasedDelta,
        balanceBefore, balanceAfter, `admin-adj:${id}:${Date.now()}`, description],
    );
  });

  const { rows: [w] } = await query('SELECT * FROM wallets WHERE user_id = $1', [id]);
  ok(res, { wallet: presentWallet(w) });
});

export default adminRouter;
