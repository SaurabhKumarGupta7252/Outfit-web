import { providerAccountsRouter } from './provider-accounts.routes.js';
import { accountInventory, candidates, useCredential } from '../../services/provider-accounts.js';
import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { config } from '../../config/env.js';
import { query, withTransaction } from '../../db/index.js';
import { requireAdmin } from '../../middleware/require-auth.js';
import { validate } from '../../middleware/validate.js';
import { AppError, badRequest, conflict, notFound } from '../../utils/errors.js';
import { offsetOf, pageMeta, paginationQuery } from '../../utils/pagination.js';
import { ok } from '../../utils/respond.js';
import { presentCategory } from '../categories/categories.routes.js';
import { garmentTypes } from '../templates/templates.routes.js';
import { presentTemplate } from '../templates/templates.service.js';
import { presentWallet, presentTransaction, ensureUserWallet } from '../wallet/wallet.service.js';
import { parseBulkUpload } from './admin.upload.js';
import { adminBannersRouter } from '../banners/banners.routes.js';
import * as purchases from '../purchases/purchases.service.js';
import { adminReportsRouter } from '../reports/reports.routes.js';
import { bulkUploadTemplates, getCategoryTree, getTemplatesForCategory, uploadTemplatesToCategory } from './admin.service.js';
import { destroyStored, fetchImageBytes, storeBuffer } from '../images/images.service.js';
import { hashPassword } from '../../security/password.js';
import { getSetting } from '../../services/settings.js';
import { supportDefaults, supportSettingsSchema } from '../../services/support-settings.js';
import { providerIds, providerLabels, routingOrder } from '../../services/generation-providers.js';
import { createNotification, deliverySummaries, sendNotification, deleteNotification, presentNotification } from '../notifications/notifications.service.js';
import { hasGenerationGarment } from '../generations/garment-source.js';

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
  garmentImagePath: httpsUrl.nullable().optional(),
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
adminRouter.use('/provider-accounts', providerAccountsRouter);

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
adminRouter.post('/purchases/recheck-outstanding', async (_req, res) => {
  ok(res, await purchases.recheckOutstandingPurchases());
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
  const { rows: [existing] } = await query(
    `SELECT c.name, c.slug, c.is_active, p.name AS parent_name
       FROM categories c LEFT JOIN categories p ON p.id = c.parent_id
      WHERE c.slug = $1`,
    [req.valid.body.slug],
  );
  if (existing) {
    const path = existing.parent_name ? `${existing.parent_name} / ${existing.name}` : existing.name;
    const visibility = existing.is_active ? 'visible' : 'hidden';
    const filter = existing.is_active ? 'All' : 'Hidden';
    throw conflict(
      `Slug "${existing.slug}" belongs to ${visibility} category "${path}". Find it in Categories → ${filter}; hidden categories can be permanently deleted there.`,
      'CATEGORY_SLUG_EXISTS',
    );
  }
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

    const { rows: [usage] } = await client.query(
      `SELECT count(*)::int AS generations FROM generations g
        JOIN templates t ON t.id = g.template_id WHERE t.category_id IN (${placeholders})`,
      allIds,
    );
    if (usage.generations > 0) {
      throw conflict(
        `Cannot permanently delete this category because its templates are used by ${usage.generations} past or current generation(s). Hide the category to preserve generation history.`,
        'CATEGORY_IN_USE',
      );
    }

    const { rows: storedImages } = await client.query(
      `SELECT DISTINCT ti.public_id FROM template_images ti
        LEFT JOIN templates t ON t.id = ti.template_id
       WHERE ti.category_id IN (${placeholders}) OR t.category_id IN (${placeholders})`,
      allIds,
    );

    const cleaned = await Promise.all(storedImages.map((image) => destroyStored(image.public_id)));
    if (cleaned.some((success) => !success)) {
      throw new AppError(503, 'STORAGE_DELETE_FAILED', 'Could not remove all stored template images. No category records were deleted; please retry.');
    }

    // Delete templates first (RESTRICT constraint); template_images cascade from templates
    await client.query(`DELETE FROM templates WHERE category_id IN (${placeholders})`, allIds);
    // Delete children, then parent (parent_id SET NULL but children already gone)
    await client.query(`DELETE FROM categories WHERE id IN (${placeholders})`, allIds);

    return {
      categoriesDeleted: allIds.length,
      templatesDeleted: counts.templates,
      storedImagesDeleted: storedImages.length,
    };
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
  const body = req.valid.body;
  if (body.isActive !== false && !hasGenerationGarment({ garmentImagePath: body.garmentImagePath })) {
    throw badRequest('Add a garment reference image before making this template visible.');
  }
  const { cols, values } = assignments(body);
  const { rows } = await run(
    `INSERT INTO templates (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
    values,
  );
  ok(res, { template: presentTemplate(rows[0], { admin: true }) }, { status: 201 });
});

adminRouter.patch('/templates/:id', validate({ params: idParams, body: z.object(templateFields).partial().strict() }), async (req, res) => {
  const body = req.valid.body;
  const { rows: [current] } = await query(
    `SELECT garment_image_path, is_active,
            EXISTS (SELECT 1 FROM template_images ti WHERE ti.template_id = templates.id AND ti.kind = 'garment') AS has_stored_garment
       FROM templates WHERE id = $1`,
    [req.valid.params.id],
  );
  if (!current) throw notFound('Template not found.');
  const nextActive = body.isActive ?? current.is_active;
  const nextPath = body.garmentImagePath === undefined ? current.garment_image_path : body.garmentImagePath;
  if (nextActive && !hasGenerationGarment({ garmentImagePath: nextPath, hasStoredGarment: current.has_stored_garment })) {
    throw badRequest('Add a garment reference image before making this template visible.');
  }
  const { cols, values } = assignments(body);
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

// Permanently delete templates only when generation history does not reference them.
adminRouter.delete('/templates/:id/purge', validate({ params: idParams }), async (req, res) => {
  const result = await withTransaction(async (client) => {
    const { rows: [template] } = await client.query('SELECT id, name FROM templates WHERE id = $1 FOR UPDATE', [req.valid.params.id]);
    if (!template) throw notFound('Template not found.');
    const { rows: [usage] } = await client.query(
      'SELECT count(*)::int AS generations FROM generations WHERE template_id = $1',
      [template.id],
    );
    if (usage.generations > 0) {
      throw conflict(
        `Cannot permanently delete "${template.name}" because it is used by ${usage.generations} past or current generation(s). Hide it to preserve generation history.`,
        'TEMPLATE_IN_USE',
      );
    }
    const { rows: storedImages } = await client.query(
      'SELECT public_id FROM template_images WHERE template_id = $1',
      [template.id],
    );
    const cleaned = await Promise.all(storedImages.map((image) => destroyStored(image.public_id)));
    if (cleaned.some((success) => !success)) {
      throw new AppError(503, 'STORAGE_DELETE_FAILED', 'Could not remove all stored template images. The template record was kept; please retry.');
    }
    await client.query('DELETE FROM templates WHERE id = $1', [template.id]);
    return { purged: true, storedImagesDeleted: storedImages.length };
  });
  ok(res, result);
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
       (SELECT count(*)::int FROM templates t WHERE t.category_id = c.id AND t.is_active) AS template_count,
       (SELECT count(*)::int FROM templates t WHERE t.category_id = c.id AND NOT t.is_active) AS hidden_template_count
     FROM categories c
     LEFT JOIN categories p ON p.id = c.parent_id
     ORDER BY COALESCE(p.name, c.name), c.parent_id NULLS FIRST, c.display_order, c.name`,
  );
  ok(res, { categories: rows });
});

// ─── Category templates (for admin panel) ─────────────────────────────────────

adminRouter.get('/categories/:id/templates', validate({
  params: idParams,
  query: z.object({ ...paginationQuery, visibility: z.enum(['visible', 'hidden', 'all']).default('visible') }),
}), async (req, res) => {
  const { page, limit, visibility } = req.valid.query;
  const result = await getTemplatesForCategory(req.valid.params.id, limit, offsetOf({ page, limit }), visibility);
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
  const ownership = `(g.user_id = $1 OR (owner.kind = 'guest' AND g.guest_session_id = owner.guest_session_id))`;
  let filter = '';
  if (status) { params.push(status); filter = ` AND g.status = $${params.length}`; }
  const [list, count] = await Promise.all([
    query(
      `SELECT g.*, t.name AS template_name, t.preview_image_url AS template_preview_url
         FROM generations g JOIN templates t ON t.id = g.template_id
         JOIN users owner ON owner.id = $1
        WHERE ${ownership}${filter}
        ORDER BY g.created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, page.limit, offsetOf(page)],
    ),
    query(`SELECT count(*)::int AS total FROM generations g JOIN users owner ON owner.id = $1 WHERE ${ownership}${filter}`, params),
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
      provider: g.provider,
      providerAttempts: g.provider_attempts || [],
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
  provider: z.enum(['magic_hour', 'youcam']).optional(),
  status: z.enum(['PENDING', 'RESERVED', 'SUBMITTED', 'PROCESSING', 'COMPLETED', 'FAILED', 'REFUNDED']).optional(),
});
const generationAdminSelect = `SELECT g.*, u.email, u.display_name, u.kind AS current_user_kind, t.name AS template_name,
  pa.account_name AS provider_account_name, pa.key_hint
  FROM generations g LEFT JOIN users u ON u.id = g.user_id
  LEFT JOIN templates t ON t.id = g.template_id
  LEFT JOIN provider_accounts pa ON pa.id = g.provider_account_id`;
function presentAdminGeneration(row) {
  return {
    id: row.id, status: row.status, userId: row.user_id, email: row.email,
    displayName: row.display_name, currentUserKind: row.current_user_kind, guestSessionId: row.guest_session_id,
    walletId: row.wallet_id, retryOf: row.retry_of, reservedFree: row.reserved_free, reservedPurchased: row.reserved_purchased,
    actorTypeAtCreation: row.actor_type_at_creation || 'unknown',
    templateId: row.template_id, templateName: row.template_name,
    applicationCredits: row.application_credits, provider: row.provider,
    providerAccountId: row.provider_account_id, providerAccountName: row.provider_account_name,
    providerKeyHint: row.key_hint, providerProjectId: row.provider_project_id,
    providerCredits: row.provider_credits, providerAttempts: row.provider_attempts || [],
    errorCode: row.error_code, errorMessage: row.error_message,
    uploadedImageId: row.uploaded_image_id, outputImageId: row.output_image_id,
    inputUrl: row.uploaded_image_id ? `/api/v1/admin/images/${row.uploaded_image_id}/content` : null,
    outputUrl: row.output_image_id ? `/api/v1/admin/images/${row.output_image_id}/content` : null,
    garmentType: row.garment_type, adminHidden: row.admin_hidden, adminHiddenReason: row.admin_hidden_reason,
    createdAt: row.created_at, submittedAt: row.submitted_at, completedAt: row.completed_at,
    updatedAt: row.updated_at,
  };
}
adminRouter.get('/generations', validate({ query: generationsQuery }), async (req, res) => {
  const { status, provider, ...page } = req.valid.query;
  const params = [];
  const clauses = [];
  if (status) { params.push(status); clauses.push(`g.status = $${params.length}`); }
  if (provider) {
    params.push(provider);
    clauses.push(`(g.provider = $${params.length} OR EXISTS (SELECT 1 FROM jsonb_array_elements(g.provider_attempts) a WHERE a->>'provider' = $${params.length}))`);
  }
  const filter = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const [list, count] = await Promise.all([
    query(`${generationAdminSelect} ${filter} ORDER BY g.created_at DESC, g.id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, page.limit, offsetOf(page)]),
    query(`SELECT count(*)::int AS total FROM generations g ${filter}`, params),
  ]);
  ok(res, { generations: list.rows.map(presentAdminGeneration) }, { meta: pageMeta(page, count.rows[0].total) });
});
adminRouter.get('/generations/:id', validate({ params: idParams }), async (req, res) => {
  const { rows: [row] } = await query(`${generationAdminSelect} WHERE g.id = $1`, [req.valid.params.id]);
  if (!row) throw notFound('Generation not found.');
  ok(res, { generation: presentAdminGeneration(row) });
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

adminRouter.get('/free-credit-preview', async (_req, res) => {
  const { rows: [row] } = await query(`
    WITH wallet_targets AS (
      SELECT w.id FROM wallets w
      LEFT JOIN guest_sessions gs ON gs.id = w.guest_session_id
      WHERE w.user_id IS NOT NULL OR gs.status = 'active'
    ), unclaimed AS (
      SELECT di.id, EXISTS (
        SELECT 1 FROM guest_sessions gs
        WHERE gs.installation_id = di.id AND gs.status = 'active'
      ) AS opened
      FROM device_installations di WHERE di.free_credit_claimed = false
    ), created AS (
      SELECT DISTINCT user_id AS id FROM generations WHERE user_id IS NOT NULL
    )
    SELECT
      (SELECT count(*)::int FROM wallet_targets) AS all_wallets,
      (SELECT count(*)::int FROM unclaimed) AS unclaimed_total,
      (SELECT count(*)::int FROM unclaimed WHERE opened) AS opened_unclaimed,
      (SELECT count(*)::int FROM unclaimed WHERE NOT opened) AS never_opened,
      (SELECT count(*)::int FROM users u WHERE u.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM created c WHERE c.id = u.id)) AS never_created
  `);
  const { amount } = await getSetting('free_credits');
  ok(res, { amount, allWallets: row.all_wallets, unclaimedTotal: row.unclaimed_total,
    openedUnclaimed: row.opened_unclaimed, neverOpened: row.never_opened, neverCreated: row.never_created });
});

const freeCreditAudienceQuery = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  scope: z.enum(['all', 'opened_unclaimed', 'never_opened', 'never_created']).default('all'),
  kind: z.enum(['all', 'user', 'guest']).default('all'),
  activity: z.enum(['all', 'created', 'none']).default('all'),
});

adminRouter.get('/free-credit-audience', validate({ query: freeCreditAudienceQuery }), async (req, res) => {
  const { from, to, scope, kind, activity } = req.valid.query;
  const params = [];
  const joinedAt = `COALESCE((SELECT MIN(gl.created_at) FROM guest_sessions gl WHERE gl.linked_user_id = u.id), u.created_at)`;
  const hasCreation = `EXISTS (
    SELECT 1 FROM generations gx
    LEFT JOIN guest_sessions gl ON gl.id = gx.guest_session_id
    WHERE gx.user_id = u.id
       OR gl.linked_user_id = u.id
       OR (u.kind = 'guest' AND gx.guest_session_id = u.guest_session_id)
  )`;
  const where = [
    'u.deleted_at IS NULL',
    '(w.user_id IS NOT NULL OR gs.status = \'active\')',
    `NOT (u.kind = 'guest' AND EXISTS (
      SELECT 1 FROM guest_sessions hidden_gs
      WHERE hidden_gs.id = u.guest_session_id AND hidden_gs.status = 'linked'
    ))`,
  ];
  if (from) { params.push(from); where.push(`${joinedAt} >= $${params.length}::date`); }
  if (to) { params.push(to); where.push(`${joinedAt} < ($${params.length}::date + interval '1 day')`); }
  if (scope === 'opened_unclaimed') where.push('di.free_credit_claimed = false AND di.id IS NOT NULL');
  if (scope === 'never_opened') where.push('di.id IS NOT NULL AND di.free_credit_claimed = false AND w.id IS NULL');
  if (scope === 'never_created') where.push(`NOT ${hasCreation}`);
  if (kind !== 'all') { params.push(kind); where.push(`u.kind = $${params.length}`); }
  if (activity === 'created') where.push(hasCreation);
  if (activity === 'none') where.push(`NOT ${hasCreation}`);
  const { rows } = await query(`
    SELECT u.id, u.kind, u.email, u.display_name, ${joinedAt} AS joined_at,
           COALESCE(w.free_balance, 0) AS free_balance,
           COALESCE(w.purchased_balance, 0) AS purchased_balance,
           (w.free_balance + w.purchased_balance) AS total_credits,
           di.free_credit_claimed,
           ${hasCreation} AS has_created
      FROM users u
      LEFT JOIN guest_sessions gs ON gs.id = u.guest_session_id
      LEFT JOIN device_installations di ON di.id = gs.installation_id
      LEFT JOIN LATERAL (
        SELECT w.* FROM wallets w
        WHERE w.user_id = u.id OR (u.kind = 'guest' AND w.guest_session_id = u.guest_session_id)
        ORDER BY w.user_id NULLS LAST LIMIT 1
      ) w ON true
     WHERE ${where.join(' AND ')}
     ORDER BY ${joinedAt} DESC, u.id DESC
    LIMIT 5000`, params);
  ok(res, { matchedCount: rows.length, users: rows.map((row) => ({
    id: row.id, kind: row.kind, email: row.email, displayName: row.display_name,
    createdAt: row.joined_at, freeBalance: Number(row.free_balance),
    purchasedBalance: Number(row.purchased_balance), totalCredits: Number(row.total_credits || 0),
    freeCreditClaimed: row.free_credit_claimed, hasCreated: row.has_created,
  })) });
});

adminRouter.post('/grant-selected-users', validate({
  body: z.object({
    userIds: z.array(z.coerce.number().int().positive()).min(1).max(5000),
    amount: z.coerce.number().int().min(1).max(100000),
  }).strict(),
}), async (req, res) => {
  const { amount } = req.valid.body;
  const ids = [...new Set(req.valid.body.userIds)];
  const campaign = randomUUID();
  const { rows } = await withTransaction(async (client) => {
    const { rows: granted } = await client.query(`
      WITH targets AS (
        SELECT u.id AS user_id, w.id AS wallet_id,
               (w.free_balance + w.purchased_balance) AS bal
          FROM users u
          LEFT JOIN guest_sessions gs ON gs.id = u.guest_session_id
          JOIN LATERAL (
            SELECT w.* FROM wallets w
            WHERE w.user_id = u.id OR (u.kind = 'guest' AND w.guest_session_id = u.guest_session_id)
            ORDER BY w.user_id NULLS LAST LIMIT 1
          ) w ON true
         WHERE u.id = ANY($1::int[]) AND u.deleted_at IS NULL
           AND (w.user_id IS NOT NULL OR gs.status = 'active')
         ORDER BY u.id FOR UPDATE OF w
      ), updated AS (
        UPDATE wallets SET free_balance = free_balance + $2, updated_at = now()
         WHERE id IN (SELECT wallet_id FROM targets)
      )
      INSERT INTO credit_transactions
        (wallet_id, transaction_type, credit_source, amount, free_delta, purchased_delta,
         balance_before, balance_after, idempotency_key, description)
      SELECT wallet_id, 'CREDIT', 'FREE_CREDIT', $2, $2, 0, bal, bal + $2,
             'bulk-selected:' || $3 || ':' || wallet_id, 'Admin selected-user credit grant'
        FROM targets RETURNING wallet_id
    `, [ids, amount, campaign]);
    return granted;
  });
  ok(res, { granted: rows.length, amount });
});

adminRouter.post('/grant-all-users', async (_req, res) => {
  const { amount } = await getSetting('free_credits');
  if (amount <= 0) throw badRequest('Set free_credits > 0 before granting.');
  const campaign = randomUUID();
  const { rows } = await withTransaction(async (client) => {
    const { rows: granted } = await client.query(`
      WITH targets AS (
        SELECT w.id AS wallet_id, (w.free_balance + w.purchased_balance) AS bal
          FROM wallets w LEFT JOIN guest_sessions gs ON gs.id = w.guest_session_id
         WHERE w.user_id IS NOT NULL OR gs.status = 'active' FOR UPDATE OF w
      ), updated AS (
        UPDATE wallets SET free_balance = free_balance + $1, updated_at = now()
         WHERE id IN (SELECT wallet_id FROM targets)
      )
      INSERT INTO credit_transactions
        (wallet_id, transaction_type, credit_source, amount, free_delta, purchased_delta,
         balance_before, balance_after, idempotency_key, description)
      SELECT wallet_id, 'CREDIT', 'FREE_CREDIT', $1, $1, 0, bal, bal + $1,
             'bulk-all:' || $2 || ':' || wallet_id, 'Admin grant to all existing users'
        FROM targets RETURNING wallet_id
    `, [amount, campaign]);
    return granted;
  });
  ok(res, { granted: rows.length, amount });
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
    const active = (await candidates('magic_hour'))[0];
    if (!active) throw badRequest('No eligible Magic Hour key. Manage accounts in Provider API keys.');
    const account = await useCredential('magic_hour', active.id, getAccount);
    ok(res, { account });
  } catch (err) {
    ok(res, { error: err.message, code: err.code || 'magic_hour_error' });
  }
});

adminRouter.get('/youcam-account', async (_req, res) => {
  try {
    const { getCredits } = await import('../../services/youcam.js');
    const active = (await candidates('youcam'))[0];
    if (!active) throw badRequest('No eligible YouCam key. Manage accounts in Provider API keys.');
    ok(res, { account: await useCredential('youcam', active.id, getCredits) });
  } catch (err) {
    ok(res, { error: err.message, code: err.code || 'youcam_error' });
  }
});

// ─── Generation providers ───────────────────────────────────────────────────

// Which providers have an API key, and the order the current routing would use.
adminRouter.get('/generation-providers', async (_req, res) => {
  const routing = await getSetting('generation_provider');
  const inventory = await accountInventory();
  const configured = (id) => inventory.some((p) => p.provider === id && (p.activeAccountId || p.environmentFallback));
  ok(res, {
    providers: providerIds.map((id) => ({ id, name: providerLabels[id], configured: configured(id) })),
    routing,
    effectiveOrder: routingOrder(routing).filter(configured),
  });
});

// ─── Settings ────────────────────────────────────────────────────────────────

const EDITABLE_SETTINGS = {
  support: supportSettingsSchema,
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
  ads: z.object({ enabled: z.boolean() }),
  generation_provider: z.object({
    mode: z.enum(['priority', 'forced']),
    forcedProvider: z.enum(providerIds),
    priority: z.array(z.enum(providerIds)).min(1).max(providerIds.length)
      .refine((list) => new Set(list).size === list.length, 'Each provider can appear only once.'),
  }),
};

adminRouter.get('/settings', async (_req, res) => {
  const { rows } = await query('SELECT setting_key, setting_value FROM app_settings');
  const stored = Object.fromEntries(rows.map((r) => [r.setting_key, r.setting_value]));
  const defaults = {
    support: supportDefaults,
    free_credits: { amount: 25 }, generation_cost: { credits: 2 }, free_grant_limits: { maxGrantsPerIpPerDay: 3 },
    app_version: { minVersion: '1.0.0', latestVersion: '1.0.0' },
    maintenance: { enabled: false, message: 'We are upgrading. Back shortly.' },
    ads: { enabled: !config.isProduction },
    generation_provider: { mode: 'priority', forcedProvider: 'magic_hour', priority: ['magic_hour', 'youcam'] },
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
  kind: z.enum(['all', 'user', 'guest']).default('all'),
  activity: z.enum(['all', 'created', 'none']).default('all'),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

function presentAdminUser(row) {
  return {
    id: row.id,
    kind: row.kind ?? 'user',
    email: row.email ?? null,
    displayName: row.display_name,
    role: row.role,
    isActive: !row.deleted_at,
    emailVerified: row.email_verified,
    googleLinked: Boolean(row.google_sub),
    hasPassword: Boolean(row.password),
    createdAt: row.joined_at ?? row.created_at,
    freeBalance: row.free_balance ?? 0,
    purchasedBalance: row.purchased_balance ?? 0,
    totalCredits: (row.free_balance ?? 0) + (row.purchased_balance ?? 0),
  };
}

adminRouter.get('/users', validate({ query: userListQuery }), async (req, res) => {
  const { search, kind, activity, from, to, ...page } = req.valid.query;
  const params = [];
  // A linked guest shadow is only a historical identity. The registered account
  // owns its wallet and generations, so showing both creates a misleading 0-credit duplicate.
  const conditions = [`NOT (u.kind = 'guest' AND EXISTS (
    SELECT 1 FROM guest_sessions hidden_gs
    WHERE hidden_gs.id = u.guest_session_id AND hidden_gs.status = 'linked'
  ))`];
  if (kind !== 'all') {
    params.push(kind);
    conditions.push(`u.kind = $${params.length}`);
  }
  if (search) {
    params.push(`%${search}%`);
    conditions.push(`(u.email ILIKE $${params.length} OR u.display_name ILIKE $${params.length} OR u.id::text = $${params.length})`);
  }
  const joinedAt = `COALESCE((SELECT MIN(gl.created_at) FROM guest_sessions gl WHERE gl.linked_user_id = u.id), u.created_at)`;
  const hasCreation = `EXISTS (
    SELECT 1 FROM generations gx
    LEFT JOIN guest_sessions gl ON gl.id = gx.guest_session_id
    WHERE gx.user_id = u.id
       OR gl.linked_user_id = u.id
       OR (u.kind = 'guest' AND gx.guest_session_id = u.guest_session_id)
  )`;
  if (from) { params.push(from); conditions.push(`${joinedAt} >= $${params.length}::date`); }
  if (to) { params.push(to); conditions.push(`${joinedAt} < ($${params.length}::date + interval '1 day')`); }
  if (activity === 'created') conditions.push(hasCreation);
  if (activity === 'none') conditions.push(`NOT ${hasCreation}`);
  const filter = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const [list, count] = await Promise.all([
    query(
      `SELECT u.*, ${joinedAt} AS joined_at, w.free_balance, w.purchased_balance
         FROM users u
         LEFT JOIN LATERAL (
           SELECT w.* FROM wallets w
            WHERE w.user_id = u.id OR (u.kind = 'guest' AND w.guest_session_id = u.guest_session_id)
            ORDER BY w.user_id NULLS LAST LIMIT 1
         ) w ON true
        ${filter} ORDER BY ${joinedAt} DESC, u.id DESC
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
       FROM users u
       LEFT JOIN LATERAL (
         SELECT w.* FROM wallets w
          WHERE w.user_id = u.id OR (u.kind = 'guest' AND w.guest_session_id = u.guest_session_id)
          ORDER BY w.user_id NULLS LAST LIMIT 1
       ) w ON true
      WHERE u.id = $1`,
    [req.valid.params.id],
  );
  if (!row) throw notFound('User not found.');
  ok(res, { user: presentAdminUser(row) });
});

adminRouter.get('/users/:id/credit-transactions', validate({
  params: z.object({ id: z.coerce.number().int().positive() }),
  query: z.object(paginationQuery),
}), async (req, res) => {
  const { id } = req.valid.params;
  const page = req.valid.query;
  const walletFilter = `w.user_id = $1 OR (u.kind = 'guest' AND w.guest_session_id = u.guest_session_id)`;
  const [list, count] = await Promise.all([
    query(
      `SELECT ct.* FROM credit_transactions ct
         JOIN wallets w ON w.id = ct.wallet_id
         JOIN users u ON u.id = $1
        WHERE ${walletFilter}
        ORDER BY ct.created_at DESC, ct.id DESC LIMIT $2 OFFSET $3`,
      [id, page.limit, offsetOf(page)],
    ),
    query(
      `SELECT count(*)::int AS total FROM credit_transactions ct
         JOIN wallets w ON w.id = ct.wallet_id
         JOIN users u ON u.id = $1
        WHERE ${walletFilter}`,
      [id],
    ),
  ]);
  ok(res, { transactions: list.rows.map(presentTransaction) }, { meta: pageMeta(page, count.rows[0].total) });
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

// ─── Devices (installation graph grouped by physical device) ─────────────────

function parseDeviceModel(fingerprint) {
  if (!fingerprint) return null;
  const parts = fingerprint.split('|');
  if (parts.length >= 3) {
    const brand = parts[0];
    const model = parts[2];
    if (model.toLowerCase().startsWith(brand.toLowerCase())) return model;
    return `${brand} ${model}`.trim();
  }
  return parts[0] || null;
}

adminRouter.get('/devices', validate({
  query: z.object({
    ...paginationQuery,
    search: z.string().trim().max(200).optional(),
  }),
}), async (req, res) => {
  const { search, ...page } = req.valid.query;
  const params = [];
  let searchFilter = '';
  if (search) {
    params.push(`%${search}%`);
    searchFilter = `AND (di.ssaid_hash ILIKE $${params.length} OR di.installation_uuid::text ILIKE $${params.length} OR di.device_model ILIKE $${params.length})`;
  }

  // Get distinct device groups (by ssaid_hash, or one per null-ssaid installation)
  const { rows: groups } = await query(`
    WITH device_groups AS (
      SELECT DISTINCT COALESCE(di.ssaid_hash, di.id::text) AS group_key,
             di.ssaid_hash,
             MIN(di.first_seen_at) AS first_seen,
             MAX(di.last_seen_at) AS last_seen,
             COUNT(*)::int AS install_count
        FROM device_installations di
       WHERE 1=1 ${searchFilter}
       GROUP BY COALESCE(di.ssaid_hash, di.id::text), di.ssaid_hash
       ORDER BY last_seen DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}
    )
    SELECT dg.group_key, dg.ssaid_hash, dg.first_seen, dg.last_seen, dg.install_count,
           di.id AS install_id, di.installation_uuid, di.platform, di.app_version,
           di.device_model, di.device_fingerprint,
           di.first_seen_at AS install_first_seen, di.last_seen_at AS install_last_seen,
           di.free_credit_claimed,
           to_jsonb(di)->>'free_credit_status' AS free_credit_status,
           to_jsonb(di)->>'free_credit_reason' AS free_credit_reason,
           to_jsonb(di)->>'free_credit_checked_at' AS free_credit_checked_at,
           NULLIF(to_jsonb(di)->>'free_credit_attempts', '')::int AS free_credit_attempts,
           di.risk_status,
           gs.id AS session_id, gs.status AS session_status, gs.linked_user_id,
           gs.created_at AS session_created_at,
           COALESCE(wg.free_balance, 0) + COALESCE(wg.purchased_balance, 0) AS session_credits,
           lu.id AS linked_id, lu.email AS linked_email, lu.display_name AS linked_name
      FROM device_groups dg
      JOIN device_installations di ON COALESCE(di.ssaid_hash, di.id::text) = dg.group_key
      LEFT JOIN guest_sessions gs ON gs.installation_id = di.id
      LEFT JOIN wallets wg ON wg.guest_session_id = gs.id
      LEFT JOIN users lu ON lu.id = gs.linked_user_id
     -- Keep device cards ordered by recent activity, but number installations
     -- chronologically (Install 1 is the oldest, newest install comes last).
     ORDER BY dg.last_seen DESC, di.first_seen_at ASC, di.id ASC, gs.created_at ASC
  `, [...params, page.limit, offsetOf(page)]);

  const countParams = search ? [params[0]] : [];
  const { rows: [{ total }] } = await query(`
    SELECT COUNT(DISTINCT COALESCE(di.ssaid_hash, di.id::text))::int AS total
      FROM device_installations di
     WHERE 1=1 ${searchFilter}
  `, countParams);

  // Group flat rows into nested structure
  const deviceMap = new Map();
  for (const row of groups) {
    if (!deviceMap.has(row.group_key)) {
      deviceMap.set(row.group_key, {
        groupKey: row.group_key,
        ssaidHash: row.ssaid_hash,
        firstSeen: row.first_seen,
        lastSeen: row.last_seen,
        installCount: row.install_count,
        installations: new Map(),
      });
    }
    const device = deviceMap.get(row.group_key);
    if (!device.installations.has(row.install_id)) {
      device.installations.set(row.install_id, {
        id: row.install_id,
        installationUuid: row.installation_uuid,
        platform: row.platform,
        appVersion: row.app_version,
        deviceModel: row.device_model || parseDeviceModel(row.device_fingerprint),
        deviceFingerprint: row.device_fingerprint || null,
        firstSeenAt: row.install_first_seen,
        lastSeenAt: row.install_last_seen,
        freeCreditClaimed: row.free_credit_claimed,
        freeCreditStatus: row.free_credit_status,
        freeCreditReason: row.free_credit_reason,
        freeCreditCheckedAt: row.free_credit_checked_at,
        freeCreditAttempts: row.free_credit_attempts,
        riskStatus: row.risk_status,
        sessions: [],
      });
    }
    if (row.session_id) {
      const inst = device.installations.get(row.install_id);
      if (!inst.sessions.some((s) => s.id === row.session_id)) {
        inst.sessions.push({
          id: row.session_id,
          status: row.session_status,
          createdAt: row.session_created_at,
          linkedUser: row.linked_id ? { id: row.linked_id, email: row.linked_email, displayName: row.linked_name } : null,
          credits: row.session_credits ?? 0,
        });
      }
    }
  }

  const devices = [...deviceMap.values()].map((d) => ({
    ...d,
    installations: [...d.installations.values()],
    deviceModel: [...d.installations.values()][0]?.deviceModel || null,
  }));

  ok(res, { devices }, { meta: pageMeta(page, total) });
});

// ─── Credit adjustments ─────────────────────────────────────────────────────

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

// ─── Notifications ──────────────────────────────────────────────────────────

adminRouter.get('/notifications', validate({
  query: z.object({
    ...paginationQuery,
    status: z.enum(['draft', 'sent', 'failed']).optional(),
  }),
}), async (req, res) => {
  const { status, ...page } = req.valid.query;
  const params = [];
  let filter = '';
  if (status) { params.push(status); filter = `WHERE n.status = $${params.length}`; }
  const [list, count] = await Promise.all([
    query(
      `SELECT n.*, u.email AS sent_by_email,
              tu.email AS target_email, tu.display_name AS target_name
         FROM notifications n
         LEFT JOIN users u ON u.id = n.sent_by
         LEFT JOIN users tu ON tu.id = n.target_user_id
        ${filter} ORDER BY n.created_at DESC
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, page.limit, offsetOf(page)],
    ),
    query(`SELECT count(*)::int AS total FROM notifications n ${filter}`, params),
  ]);
  ok(res, {
    notifications: (await deliverySummaries(list.rows)).map((row) => ({
      ...presentNotification(row),
      sentByEmail: row.sent_by_email ?? null,
      targetEmail: row.target_email ?? null,
      targetName: row.target_name ?? null,
    })),
  }, { meta: pageMeta(page, count.rows[0].total) });
});

adminRouter.post('/notifications', validate({
  body: z.object({
    title: z.string().trim().min(1).max(200),
    body: z.string().trim().min(1).max(2000),
    imageUrl: z.string().url().max(2048).nullable().optional(),
    deepLink: z.string().max(500).nullable().optional(),
    targetType: z.enum(['broadcast', 'user']).default('broadcast'),
    targetUserId: z.coerce.number().int().positive().optional(),
    sendNow: z.boolean().default(false),
  }).strict().refine(
    (d) => d.targetType !== 'user' || d.targetUserId,
    { message: 'targetUserId is required when targetType is user' },
  ),
}), async (req, res) => {
  const { sendNow, ...data } = req.valid.body;
  const notif = await createNotification(data);
  if (sendNow) {
    const sent = await sendNotification(notif.id, req.auth.userId);
    return ok(res, { notification: presentNotification(sent) }, { status: 201 });
  }
  ok(res, { notification: presentNotification(notif) }, { status: 201 });
});

adminRouter.post('/notifications/:id/send', validate({
  params: z.object({ id: z.string().uuid() }),
}), async (req, res) => {
  const sent = await sendNotification(req.valid.params.id, req.auth.userId);
  if (!sent) throw notFound('Notification not found.');
  ok(res, { notification: presentNotification(sent) });
});

adminRouter.delete('/notifications/:id', validate({
  params: z.object({ id: z.string().uuid() }),
}), async (req, res) => {
  const deleted = await deleteNotification(req.valid.params.id);
  if (!deleted) throw notFound('Notification not found.');
  ok(res, { deleted: true });
});

export default adminRouter;
