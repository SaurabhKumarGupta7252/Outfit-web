import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../../middleware/validate.js';
import { badRequest, notFound } from '../../utils/errors.js';
import { ok } from '../../utils/respond.js';
import { parseBulkUpload } from '../admin/admin.upload.js';
import { destroyStored, fetchImageBytes, sniffImageType, storeBuffer } from '../images/images.service.js';
import {
  BANNER_SLOTS, bannerBody, clearBanner, getBannerRow, listActiveBanners, listAllBanners,
  setBannerImage, slotParams, swapBannerSlots, updateBanner,
} from './banners.service.js';

async function sendBannerImage(res, row, cacheControl) {
  const content = await fetchImageBytes({ public_id: row.image_public_id, format: row.image_format, mime_type: row.image_mime_type });
  res.set({
    'Content-Type': row.image_mime_type || content.contentType,
    'Cache-Control': cacheControl,
    'X-Content-Type-Options': 'nosniff',
  });
  res.status(200).send(content.body);
}

// ─── Public: what the app's home screen shows ────────────────────────────────

export const homeRouter = Router();

// Live banners in slot order (1 first). Slots that are off or have no image are left out.
homeRouter.get('/banners', async (_req, res) => {
  const banners = await listActiveBanners();
  res.set('Cache-Control', 'public, max-age=60');
  ok(res, { banners });
});

// Banner artwork. Marketing images, so no auth; only live banners are served.
homeRouter.get('/banners/:slot/image', validate({ params: slotParams }), async (req, res) => {
  const row = await getBannerRow(req.valid.params.slot);
  if (!row.is_active || !row.image_public_id) throw notFound('Banner image not found.');
  await sendBannerImage(res, row, 'public, max-age=86400');
});

// ─── Admin: mounted at /admin/home-banners behind requireAdmin ───────────────

export const adminBannersRouter = Router();

adminBannersRouter.get('/', async (_req, res) => {
  ok(res, { banners: await listAllBanners(), slots: BANNER_SLOTS });
});

adminBannersRouter.put('/:slot', validate({ params: slotParams, body: bannerBody }), async (req, res) => {
  ok(res, { banner: await updateBanner(req.valid.params.slot, req.valid.body) });
});

// Field "images" (first file is used), JPEG/PNG/WebP up to 10 MB. Replaces any existing image.
adminBannersRouter.post('/:slot/image', validate({ params: slotParams }), parseBulkUpload, async (req, res) => {
  const file = req.files?.[0];
  if (!file) throw badRequest('No image file provided.');
  const type = sniffImageType(file.buffer);
  if (!type) throw badRequest('The file is not a JPEG, PNG or WebP image.');

  const { slot } = req.valid.params;
  await getBannerRow(slot);
  const stored = await storeBuffer(file.buffer, 'banner');
  let result;
  try {
    result = await setBannerImage(slot, stored, type.mime);
  } catch (error) {
    await destroyStored(stored.public_id);
    throw error;
  }
  if (result.previousPublicId) await destroyStored(result.previousPublicId);
  ok(res, { banner: result.banner });
});

// Admin preview: serves the image even while the banner is off.
adminBannersRouter.get('/:slot/image', validate({ params: slotParams }), async (req, res) => {
  const row = await getBannerRow(req.valid.params.slot);
  if (!row.image_public_id) throw notFound('This banner has no image yet.');
  await sendBannerImage(res, row, 'private, max-age=300');
});

// Empties the slot and deletes its image.
adminBannersRouter.delete('/:slot', validate({ params: slotParams }), async (req, res) => {
  const { banner, previousPublicId } = await clearBanner(req.valid.params.slot);
  if (previousPublicId) await destroyStored(previousPublicId);
  ok(res, { banner });
});

// Moves a banner to another slot; the banner there takes this one's place.
adminBannersRouter.post('/:slot/move', validate({
  params: slotParams,
  body: z.object({ to: z.number().int().min(1).max(BANNER_SLOTS) }).strict(),
}), async (req, res) => {
  ok(res, { banners: await swapBannerSlots(req.valid.params.slot, req.valid.body.to) });
});
