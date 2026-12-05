import { z } from 'zod';
import { query } from '../../db/index.js';
import { badRequest, notFound } from '../../utils/errors.js';

export const BANNER_SLOTS = 4;
export const bannerActionTypes = ['none', 'category', 'template', 'url'];

export const slotParams = z.object({ slot: z.coerce.number().int().min(1).max(BANNER_SLOTS) });

const optionalText = (max) => z.string().trim().max(max).nullable().optional()
  .transform((value) => (value === '' ? null : value));

// Body for PUT /admin/home-banners/:slot. Every field is optional so a partial save works.
export const bannerBody = z.object({
  title: optionalText(80),
  subtitle: optionalText(160),
  ctaLabel: optionalText(40),
  actionType: z.enum(bannerActionTypes).optional(),
  actionValue: z.string().trim().max(2048).nullable().optional(),
  isActive: z.boolean().optional(),
}).strict();

/**
 * Checks that an action type and value belong together and normalises the value.
 * Pure: the database lookups for category/template happen in assertActionTarget.
 */
export function normalizeAction(actionType, actionValue) {
  const value = typeof actionValue === 'string' ? actionValue.trim() : actionValue;
  if (actionType === 'none') return { actionType, actionValue: null };
  if (!value) throw badRequest(`Choose a ${actionType === 'url' ? 'link' : actionType} for this banner's tap action.`);
  if (actionType === 'url') {
    let url;
    try { url = new URL(value); } catch { throw badRequest('The link must be a full https:// address.'); }
    if (url.protocol !== 'https:') throw badRequest('The link must start with https://.');
    return { actionType, actionValue: url.toString() };
  }
  if (!z.string().uuid().safeParse(value).success) throw badRequest(`That ${actionType} id is not valid.`);
  return { actionType, actionValue: value };
}

async function assertActionTarget(actionType, actionValue) {
  if (actionType === 'category') {
    const { rows } = await query('SELECT 1 FROM categories WHERE id = $1 AND is_active', [actionValue]);
    if (!rows[0]) throw badRequest('That category does not exist or is hidden.');
  }
  if (actionType === 'template') {
    const { rows } = await query('SELECT 1 FROM templates WHERE id = $1 AND is_active', [actionValue]);
    if (!rows[0]) throw badRequest('That template does not exist or is hidden.');
  }
}

export function bannerImageUrl(row) {
  if (!row.image_public_id) return null;
  const version = row.image_updated_at ? new Date(row.image_updated_at).getTime() : 0;
  return `/api/v1/home/banners/${row.slot}/image?v=${version}`;
}

/** Shape sent to the app. */
export function presentBanner(row) {
  return {
    slot: row.slot,
    title: row.title,
    subtitle: row.subtitle,
    ctaLabel: row.cta_label,
    action: { type: row.action_type, value: row.action_value },
    imageUrl: bannerImageUrl(row),
    imageWidth: row.image_width,
    imageHeight: row.image_height,
    updatedAt: row.updated_at,
  };
}

/** Shape sent to the admin panel: adds state and the action target's name. */
export function presentAdminBanner(row) {
  return {
    ...presentBanner(row),
    id: row.id,
    isActive: row.is_active,
    hasImage: Boolean(row.image_public_id),
    actionLabel: row.action_label ?? null,
  };
}

const adminSelect = `
  SELECT b.*,
         CASE b.action_type
           WHEN 'category' THEN (SELECT c.name FROM categories c WHERE c.id::text = b.action_value)
           WHEN 'template' THEN (SELECT t.name FROM templates t WHERE t.id::text = b.action_value)
         END AS action_label
    FROM home_banners b`;

export async function listActiveBanners() {
  const { rows } = await query(
    `SELECT * FROM home_banners WHERE is_active AND image_public_id IS NOT NULL ORDER BY slot`,
  );
  return rows.map(presentBanner);
}

export async function listAllBanners() {
  const { rows } = await query(`${adminSelect} ORDER BY b.slot`);
  return rows.map(presentAdminBanner);
}

export async function getBannerRow(slot) {
  const { rows: [row] } = await query('SELECT * FROM home_banners WHERE slot = $1', [slot]);
  if (!row) throw notFound('Banner slot not found.');
  return row;
}

async function getAdminBanner(slot) {
  const { rows: [row] } = await query(`${adminSelect} WHERE b.slot = $1`, [slot]);
  if (!row) throw notFound('Banner slot not found.');
  return presentAdminBanner(row);
}

const textColumns = { title: 'title', subtitle: 'subtitle', ctaLabel: 'cta_label', isActive: 'is_active' };

export async function updateBanner(slot, body) {
  const current = await getBannerRow(slot);
  const sets = [];
  const values = [];
  const set = (col, value) => { values.push(value); sets.push(`${col} = $${values.length + 1}`); };

  for (const [key, col] of Object.entries(textColumns)) {
    if (body[key] !== undefined) set(col, body[key]);
  }

  if (body.actionType !== undefined || body.actionValue !== undefined) {
    const action = normalizeAction(body.actionType ?? current.action_type, body.actionValue !== undefined ? body.actionValue : current.action_value);
    await assertActionTarget(action.actionType, action.actionValue);
    set('action_type', action.actionType);
    set('action_value', action.actionValue);
  }

  if (body.isActive === true && !current.image_public_id) {
    throw badRequest('Upload an image before turning this banner on.');
  }
  if (!sets.length) throw badRequest('Nothing to update.');

  await query(`UPDATE home_banners SET ${sets.join(', ')}, updated_at = now() WHERE slot = $1`, [slot, ...values]);
  return getAdminBanner(slot);
}

/** Saves a newly stored image on the slot and returns the previous public id (to delete). */
export async function setBannerImage(slot, stored, mime) {
  const current = await getBannerRow(slot);
  await query(
    `UPDATE home_banners
        SET image_public_id = $2, image_format = $3, image_mime_type = $4, image_width = $5, image_height = $6,
            image_updated_at = now(), updated_at = now()
      WHERE slot = $1`,
    [slot, stored.public_id, stored.format, mime, stored.width ?? null, stored.height ?? null],
  );
  return { banner: await getAdminBanner(slot), previousPublicId: current.image_public_id };
}

/** Empties a slot: removes text, action and image, and turns it off. Returns the old image public id. */
export async function clearBanner(slot) {
  const current = await getBannerRow(slot);
  await query(
    `UPDATE home_banners
        SET title = NULL, subtitle = NULL, cta_label = NULL, action_type = 'none', action_value = NULL,
            is_active = false, image_public_id = NULL, image_format = NULL, image_mime_type = NULL,
            image_width = NULL, image_height = NULL, image_updated_at = NULL, updated_at = now()
      WHERE slot = $1`,
    [slot],
  );
  return { banner: await getAdminBanner(slot), previousPublicId: current.image_public_id };
}

/** Swaps the contents of two slots (the unique slot constraint is deferrable). */
export async function swapBannerSlots(from, to) {
  if (from === to) throw badRequest('Choose a different slot.');
  await query(
    `UPDATE home_banners SET slot = CASE slot WHEN $1::smallint THEN $2::smallint ELSE $1::smallint END, updated_at = now()
      WHERE slot IN ($1::smallint, $2::smallint)`,
    [from, to],
  );
  return listAllBanners();
}
