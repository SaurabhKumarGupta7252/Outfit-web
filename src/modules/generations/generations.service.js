import { query } from '../../db/index.js';
import { providerPlan } from '../../services/generation-providers.js';
import { getSetting } from '../../services/settings.js';
import { AppError, conflict, notFound } from '../../utils/errors.js';
import { findOwnedImage, ownerClause, signedUrl } from '../images/images.service.js';
import { getWalletForPrincipal } from '../wallet/wallet.service.js';
import { kickGeneration } from './generations.worker.js';
import { storedGarmentType } from './garment-type.js';
import { logger } from '../../logger.js';
import { hasGenerationGarment } from './garment-source.js';

// What the app shows for each stored error code. Provider details stay in the database.
const userMessages = {
  PREPARATION_FAILED: 'We could not prepare your photo. Your credits were returned.',
  PROVIDER_REJECTED: 'This photo could not be processed. Try a clear, full-body photo. Your credits were returned.',
  PROVIDER_ERROR: 'The outfit could not be created. Your credits were returned.',
  PROVIDER_CANCELED: 'The generation was cancelled. Your credits were returned.',
  PROVIDER_NO_OUTPUT: 'The outfit could not be created. Your credits were returned.',
  PROVIDER_TIMEOUT: 'This took too long and was stopped. Your credits were returned.',
  PROVIDER_UNAVAILABLE: 'Outfit generation is temporarily unavailable. Your credits were returned.',
  PROVIDER_SUBMIT_UNCERTAIN: 'We could not reach the generation service. Your credits were returned.',
  SUBMIT_INTERRUPTED: 'The generation was interrupted. Your credits were returned.',
};

const selectGeneration = `
  SELECT g.*, t.name AS template_name, t.preview_image_url AS template_preview_image_url,
         t.garment_type AS template_garment_type
    FROM generations g JOIN templates t ON t.id = g.template_id`;

// A generation that went back to RESERVED to switch provider is shown as still processing:
// the switch happens on the server and the app never sees it.
function visibleStatus(row) {
  const switching = row.status === 'RESERVED' && Array.isArray(row.provider_attempts) && row.provider_attempts.length > 0;
  return switching ? 'PROCESSING' : row.status;
}

export function presentGeneration(row, { withSignedUrl = false, outputImage = null } = {}) {
  const done = row.status === 'COMPLETED';
  const failed = row.status === 'REFUNDED' || row.status === 'FAILED';
  const generation = {
    id: row.id,
    status: visibleStatus(row),
    isFinal: done || failed,
    template: {
      id: row.template_id,
      name: row.template_name,
      previewImageUrl: row.template_preview_image_url,
      garmentType: row.template_garment_type,
    },
    uploadedImageId: row.uploaded_image_id,
    creditsReserved: row.application_credits,
    creditsCharged: done ? row.application_credits : 0,
    creditsRefunded: row.status === 'REFUNDED' ? row.application_credits : 0,
    output: done && row.output_image_id
      ? { imageId: row.output_image_id, contentUrl: `/api/v1/images/${row.output_image_id}/content` }
      : null,
    error: failed
      ? { code: row.error_code, message: userMessages[row.error_code] || 'The outfit could not be created.' }
      : null,
    retryOf: row.retry_of,
    createdAt: row.created_at,
    completedAt: row.completed_at,
  };
  if (withSignedUrl && generation.output && outputImage) generation.output.signedUrl = signedUrl(outputImage);
  return generation;
}

export async function findOwnedGeneration(auth, id) {
  const owner = ownerClause(auth, 'g', 2);
  const { rows } = await query(`${selectGeneration} WHERE g.id = $1 AND ${owner.sql}`, [id, owner.value]);
  if (!rows[0]) throw notFound('Generation not found.');
  return rows[0];
}

export async function getGenerationDetail(auth, id) {
  const row = await findOwnedGeneration(auth, id);
  let outputImage = null;
  if (row.status === 'COMPLETED' && row.output_image_id) {
    const { rows } = await query('SELECT * FROM images WHERE id = $1 AND deleted_at IS NULL', [row.output_image_id]);
    outputImage = rows[0] || null;
  }
  return presentGeneration(row, { withSignedUrl: true, outputImage });
}

export async function listOwnedGenerations(auth, { status }, limit, offset) {
  const owner = ownerClause(auth, 'g', 1);
  const params = [owner.value];
  let filter = ' AND g.admin_hidden = false';
  if (status === 'PROCESSING') {
    // Includes generations that are switching provider, which the app sees as processing.
    filter += ` AND (g.status = 'PROCESSING' OR (g.status = 'RESERVED' AND jsonb_array_length(g.provider_attempts) > 0))`;
  } else if (status) {
    params.push(status);
    filter += ` AND g.status = $${params.length}`;
  }
  const [list, count] = await Promise.all([
    query(
      `${selectGeneration} WHERE ${owner.sql}${filter} ORDER BY g.created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    ),
    query(`SELECT count(*)::int AS total FROM generations g WHERE ${owner.sql}${filter}`, params),
  ]);
  return { generations: list.rows.map((row) => presentGeneration(row)), total: count.rows[0].total };
}

// Validates everything first, then reserves the credits and creates the generation in one
// database call. The same Idempotency-Key always maps to the same generation, so a retried
// request, a double tap or an app restart can never charge twice.
export async function createGeneration(auth, { templateId, imageId, garmentType }, idempotencyKey, retryOf = null) {
  if (!(await providerPlan()).length) {
    throw new AppError(503, 'GENERATION_UNAVAILABLE', 'Outfit generation is not configured on the server.');
  }

  const { rows: [template] } = await query(
    `SELECT t.id, t.garment_image_path,
            EXISTS (SELECT 1 FROM template_images ti WHERE ti.template_id = t.id AND ti.kind = 'garment') AS has_stored_garment
       FROM templates t JOIN categories c ON c.id = t.category_id
      WHERE t.id = $1 AND t.is_active AND c.is_active`,
    [templateId],
  );
  if (!template) {
    // A client can hold a catalog item from before an admin deactivated it or removed
    // its reference garment. Return a useful conflict instead of an opaque 404 so the
    // app can refresh its catalog and the user can choose a current outfit.
    const { rows: [existing] } = await query(
      `SELECT t.id, t.is_active, c.is_active AS category_active,
              BTRIM(t.garment_image_path) ILIKE 'https://%' AS has_remote_garment,
              EXISTS (SELECT 1 FROM template_images ti WHERE ti.template_id = t.id AND ti.kind = 'garment') AS has_stored_garment
         FROM templates t JOIN categories c ON c.id = t.category_id
        WHERE t.id = $1`,
      [templateId],
    );
    if (existing) {
      throw conflict(
        !existing.is_active || !existing.category_active
          ? 'This outfit is no longer available. Refresh the catalog and choose another outfit.'
          : 'This outfit is not ready for generation yet. Refresh the catalog and choose another outfit.',
        'TEMPLATE_UNAVAILABLE',
      );
    }
    throw notFound('Template not found. Refresh the catalog and choose another outfit.');
  }
  if (!hasGenerationGarment({
    garmentImagePath: template.garment_image_path,
    hasStoredGarment: template.has_stored_garment,
  })) {
    throw conflict('This template is not available yet.', 'TEMPLATE_UNAVAILABLE');
  }

  const image = await findOwnedImage(auth, imageId);
  if (image.kind !== 'upload') throw new AppError(400, 'VALIDATION_ERROR', 'Choose one of your uploaded photos.');

  const wallet = await getWalletForPrincipal(auth);
  const { credits } = await getSetting('generation_cost');

  let result;
  try {
    ({ rows: [{ result }] } = await query(
      'SELECT fn_reserve_generation($1, $2, $3, $4, $5, $6, $7, $8) AS result',
      [wallet.id, auth.userId, auth.kind === 'guest' ? auth.guestSessionId : null, template.id, image.id, credits, idempotencyKey, retryOf],
    ));
  } catch (error) {
    if (String(error.message).includes('INSUFFICIENT_CREDITS')) {
      throw new AppError(402, 'INSUFFICIENT_CREDITS', `You need ${credits} credits to generate an outfit.`);
    }
    throw error;
  }

  if (result.created) {
    await saveGarmentType(result.id, storedGarmentType(garmentType));
    kickGeneration(result.id);
  }
  return { generation: await getGenerationDetail(auth, result.id), created: result.created };
}

// Records the fit zone before the worker submits the job. If the column is missing (the
// 0009 migration has not run yet) the generation still goes ahead with the template's type.
async function saveGarmentType(id, garmentType) {
  if (!garmentType) return;
  try {
    await query('UPDATE generations SET garment_type = $2 WHERE id = $1', [id, garmentType]);
  } catch (error) {
    if (error.code !== '42703') throw error;
    logger.warn({ generationId: id }, 'generations.garment_type is missing; run migration 0009. Using the template garment type.');
  }
}

// Retrying creates a new generation (and a new reservation) for the same photo and template.
export async function retryGeneration(auth, id, idempotencyKey) {
  const previous = await findOwnedGeneration(auth, id);
  if (!['REFUNDED', 'FAILED'].includes(previous.status)) {
    throw conflict('Only a failed generation can be retried.', 'GENERATION_NOT_RETRYABLE');
  }
  if (!previous.uploaded_image_id) throw conflict('The original photo is no longer available.', 'IMAGE_UNAVAILABLE');
  return createGeneration(
    auth,
    { templateId: previous.template_id, imageId: previous.uploaded_image_id, garmentType: previous.garment_type ?? undefined },
    idempotencyKey,
    previous.id,
  );
}
