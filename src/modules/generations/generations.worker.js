import { useCredential, markAccountFailure, credentialHealth } from '../../services/provider-accounts.js';
import { query } from '../../db/index.js';
import { config } from '../../config/env.js';
import { logger } from '../../logger.js';
import { getProvider, nextProviderAccount } from '../../services/generation-providers.js';
import { providerGarmentType } from './garment-type.js';
import { remoteGarmentPath } from './garment-source.js';
import { getSetting } from '../../services/settings.js';
import { destroyStored, fetchImageBytes, saveImage, sniffImageType } from '../images/images.service.js';

// Background processing for generations. All state lives in the database, so after a crash
// or restart the worker continues from the stored provider project id instead of submitting
// the job again.
//
//   RESERVED   -> submit(): pick a provider, upload both images, create the job, store its id
//   SUBMITTED  -> poll():   read the job status until it finishes
//   PROCESSING -> poll()
//
// Provider fallback: when a provider fails for a reason another provider could get past
// (no credits, outage, rate limit, job error, timeout) the generation moves on to the next
// provider allowed by the admin's routing. The user's credit reservation is the same the
// whole time, so there is exactly one debit and at most one refund. Every attempt is kept
// in generations.provider_attempts for the admin.
//
// A row is "claimed" with poll_locked_until so two workers never handle it at once.

const maxGarmentBytes = 15 * 1024 * 1024;

async function refund(id, code, detail) {
  const { rows } = await query('SELECT fn_refund_generation($1, $2, $3) AS refunded', [id, code, detail ?? null]);
  if (rows[0].refunded) logger.warn({ generationId: id, code, detail }, 'Generation failed; credits refunded');
  return rows[0].refunded;
}

async function fetchGarment(path) {
  if (!/^https:\/\//i.test(path)) throw new Error('Template garment image must be an https URL.');
  const response = await fetch(path, { signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`Garment image responded with ${response.status}.`);
  const body = Buffer.from(await response.arrayBuffer());
  if (body.length > maxGarmentBytes) throw new Error('Garment image is too large.');
  return body;
}

function requireType(buffer, label) {
  const type = sniffImageType(buffer);
  if (!type) throw new Error(`${label} is not a JPEG, PNG or WebP image.`);
  return type;
}

function attemptRecord(provider, failure, projectId = null, accountId = null, retryNextKey = false) {
  return {
    provider,
    accountId,
    retryNextKey,
    projectId,
    code: failure?.code ?? null,
    detail: failure?.detail ? String(failure.detail).slice(0, 300) : null,
    at: new Date().toISOString(),
  };
}

async function recordAttempt(id, attempt) {
  await query(
    `UPDATE generations SET provider_attempts = provider_attempts || $2::jsonb,
            provider = CASE WHEN provider_project_id IS NULL THEN $3 ELSE provider END,
            provider_account_id = CASE WHEN provider_project_id IS NULL THEN $4 ELSE provider_account_id END, updated_at = now()
      WHERE id = $1`,
    [id, JSON.stringify([attempt]), attempt.provider, attempt.accountId || null],
  );
}

async function submit(id) {
  const { rows: [generation] } = await query(
    `UPDATE generations SET poll_locked_until = now() + interval '10 minutes'
      WHERE id = $1 AND status = 'RESERVED' AND provider_project_id IS NULL
        AND (poll_locked_until IS NULL OR poll_locked_until < now())
      RETURNING *`,
    [id],
  );
  if (!generation) return;

  const attempts = Array.isArray(generation.provider_attempts) ? [...generation.provider_attempts] : [];
  let selection = await nextProviderAccount(attempts);
  let providerId = selection?.provider;
  if (!providerId) {
    const last = attempts.at(-1);
    await refund(id, last?.code || 'PROVIDER_UNAVAILABLE', last?.detail || 'No generation provider is available.');
    return;
  }

  // Our own inputs are prepared once and shared by every provider attempt.
  let inputs;
  try {
    const { rows: [template] } = await query('SELECT garment_image_path, garment_type FROM templates WHERE id = $1', [generation.template_id]);
    const { rows: [image] } = await query('SELECT * FROM images WHERE id = $1 AND deleted_at IS NULL', [generation.uploaded_image_id]);
    const { rows: [storedGarment] } = await query(
      `SELECT public_id, format, mime_type FROM template_images
        WHERE template_id = $1 AND kind = 'garment' ORDER BY created_at DESC LIMIT 1`,
      [generation.template_id],
    );
    const garmentPath = remoteGarmentPath(template?.garment_image_path);
    if ((!garmentPath && !storedGarment) || !image) {
      throw new Error('Template or photo is no longer available.');
    }
    const garmentRequest = garmentPath
      ? fetchGarment(garmentPath)
      : fetchImageBytes(storedGarment).then(({ body }) => body);
    const [person, garment] = await Promise.all([fetchImageBytes(image), garmentRequest]);
    inputs = {
      person: { body: person.body, extension: requireType(person.body, 'Photo').extension, image },
      garment: { body: garment, extension: requireType(garment, 'Garment image').extension },
      // The user's fit zone wins; auto (NULL) falls back to the template's garment type.
      garmentType: providerGarmentType(generation.garment_type, template.garment_type),
      name: `generation-${id}`,
    };
  } catch (error) {
    // Nothing has been submitted yet, so failing here is safe. No provider would do better.
    await refund(id, 'PREPARATION_FAILED', error.message);
    return;
  }

  while (providerId) {
    const provider = getProvider(providerId);
    let project;
    try {
      project = await useCredential(providerId, selection.id, () => provider.submit(inputs));
    } catch (error) {
      // A create call is never repeated on the same key. If it may have been accepted
      // (timeout, dropped connection, 5xx) the job name lets it be found in that dashboard.
      const failure = provider.failure(error);
      const retryNextKey = Boolean(credentialHealth(error)) && !error.uncertain;
      await markAccountFailure(selection.id, error);
      const attempt = attemptRecord(providerId, failure, null, selection.id, retryNextKey);
      attempts.push(attempt);
      await recordAttempt(id, attempt);
      if (['PROVIDER_SUBMIT_UNCERTAIN', 'PROVIDER_UNAVAILABLE'].includes(failure.code)) {
        logger.error({ generationId: id, provider: providerId, code: failure.code, status: error.status, providerCode: error.code },
          'Generation provider submission problem needs attention');
      }
      const next = failure.fallback ? await nextProviderAccount(attempts) : null;
      if (!next) {
        await refund(id, failure.code, `${providerId}: ${failure.detail}`);
        return;
      }
      logger.warn({ generationId: id, from: providerId, to: next, code: failure.code }, 'Switching generation provider');
      selection = next;
      providerId = next.provider;
      continue;
    }

    try {
      await query(
        `UPDATE generations
            SET status = 'SUBMITTED', provider = $2, provider_project_id = $3, provider_credits = $4,
                provider_account_id = $5, submitted_at = now(), updated_at = now(), poll_locked_until = NULL
          WHERE id = $1`,
        [id, providerId, project.id, project.creditsCharged, selection.id],
      );
    } catch (error) {
      logger.error({ generationId: id, provider: providerId, providerProjectId: project.id, err: error }, 'Could not store provider project id');
    }
    if (selection.id) await query('UPDATE provider_accounts SET last_used_at = now() WHERE id = $1', [selection.id]);
    return;
  }
}

// Sends a submitted generation back to RESERVED for the next provider, or refunds it when
// no provider is left. Returns once the row has moved on either way.
async function failOver(generation, failure) {
  if (failure.retryNextKey) await markAccountFailure(generation.provider_account_id, { code: failure.providerErrorCode });
  const attempt = attemptRecord(generation.provider, failure, generation.provider_project_id, generation.provider_account_id, failure.retryNextKey || false);
  const attempts = [...(generation.provider_attempts || []), attempt];
  const next = failure.fallback ? await nextProviderAccount(attempts) : null;
  if (!next) {
    await recordAttempt(generation.id, attempt);
    await refund(generation.id, failure.code, `${generation.provider}: ${failure.detail}`);
    return;
  }

  const { rowCount } = await query(
    `UPDATE generations
        SET status = 'RESERVED', provider_account_id = NULL, provider_project_id = NULL, provider_credits = NULL, submitted_at = NULL,
            provider_attempts = provider_attempts || $2::jsonb, updated_at = now(), poll_locked_until = NULL
      WHERE id = $1 AND status IN ('SUBMITTED', 'PROCESSING')`,
    [generation.id, JSON.stringify([attempt])],
  );
  if (rowCount) {
    logger.warn({ generationId: generation.id, from: generation.provider, to: next, code: failure.code }, 'Switching generation provider');
    kickGeneration(generation.id);
  }
}

async function complete(generation, url, creditsCharged) {
  if (!url) return failOver(generation, { code: 'PROVIDER_NO_OUTPUT', detail: 'Completed without a download URL.', fallback: true });

  // Provider URLs expire, so the result is copied into our own private storage.
  const response = await fetch(url, { signal: AbortSignal.timeout(60000) });
  if (!response.ok) throw new Error(`Result download responded with ${response.status}.`);
  const body = Buffer.from(await response.arrayBuffer());
  const type = requireType(body, 'Result');

  // Read the owner again: the guest may have registered while the job was running.
  const { rows: [current] } = await query('SELECT user_id, guest_session_id FROM generations WHERE id = $1', [generation.id]);
  const image = await saveImage(body, { userId: current.user_id, guestSessionId: current.guest_session_id }, 'result', type.mime);

  const { rows } = await query('SELECT fn_commit_generation($1, $2, $3) AS committed', [generation.id, image.id, creditsCharged]);
  if (!rows[0].committed) {
    await query('UPDATE images SET deleted_at = now() WHERE id = $1', [image.id]);
    await destroyStored(image.public_id);
  }
}

async function poll(generation, timeoutMinutes) {
  const ageMinutes = (Date.now() - new Date(generation.submitted_at || generation.created_at).getTime()) / 60000;
  const timedOut = ageMinutes > timeoutMinutes;
  const provider = getProvider(generation.provider);
  if (!provider) {
    await refund(generation.id, 'PROVIDER_ERROR', `Unknown provider ${generation.provider}.`);
    return;
  }

  let project;
  try {
    project = await useCredential(generation.provider, generation.provider_account_id, () => provider.status(generation.provider_project_id));
  } catch (error) {
    logger.warn({ generationId: generation.id, provider: generation.provider, providerCode: error.code }, 'Provider status check failed');
    if (timedOut) await failOver(generation, { code: 'PROVIDER_TIMEOUT', detail: 'Status could not be read before the time limit.', fallback: true });
    return;
  }

  if (project.state === 'complete') {
    try {
      await complete(generation, project.url, project.creditsCharged);
    } catch (error) {
      logger.warn({ generationId: generation.id, err: error }, 'Could not store generation result yet');
      if (timedOut) await failOver(generation, { code: 'PROVIDER_NO_OUTPUT', detail: error.message, fallback: true });
    }
    return;
  }
  if (project.state === 'failed') {
    await failOver(generation, project.failure);
    return;
  }
  if (timedOut) {
    await failOver(generation, { code: 'PROVIDER_TIMEOUT', detail: `Still ${project.state} after ${timeoutMinutes} minutes.`, fallback: true });
    return;
  }
  if (project.state === 'rendering' && generation.status === 'SUBMITTED') {
    await query(`UPDATE generations SET status = 'PROCESSING', updated_at = now() WHERE id = $1 AND status = 'SUBMITTED'`, [generation.id]);
  }
}

let ticking = false;

export async function runWorkerOnce() {
  if (ticking) return;
  ticking = true;
  try {
    const { timeoutMinutes } = await getSetting('generation_limits');

    const { rows: open } = await query(
      `UPDATE generations SET poll_locked_until = now() + interval '2 minutes'
        WHERE id IN (
          SELECT id FROM generations
           WHERE status IN ('SUBMITTED', 'PROCESSING')
             AND (poll_locked_until IS NULL OR poll_locked_until < now())
           ORDER BY updated_at LIMIT 10 FOR UPDATE SKIP LOCKED)
        RETURNING *`,
    );
    for (const generation of open) {
      try {
        await poll(generation, timeoutMinutes);
      } catch (error) {
        logger.error({ generationId: generation.id, err: error }, 'Generation poll failed');
      } finally {
        await query(
          `UPDATE generations SET poll_locked_until = NULL WHERE id = $1 AND status IN ('SUBMITTED', 'PROCESSING')`,
          [generation.id],
        ).catch(() => {});
      }
    }

    // Reservations nobody has claimed (the in-process kick was lost, e.g. by a restart right
    // after a provider switch) are submitted. submit() claims them, so this cannot double up.
    const { rows: waiting } = await query(
      `SELECT id FROM generations
        WHERE status = 'RESERVED' AND poll_locked_until IS NULL
          AND updated_at < now() - interval '20 seconds' AND updated_at > now() - interval '6 minutes'
        LIMIT 10`,
    );
    for (const { id } of waiting) kickGeneration(id);

    // Reservations stuck for minutes: a submit that was claimed but never finished (the server
    // stopped mid-submit, so the provider may have the job and it is not sent again) or one
    // that could never be claimed. The user is refunded.
    const { rows: stale } = await query(
      `SELECT id FROM generations
        WHERE status = 'RESERVED' AND (poll_locked_until IS NULL OR poll_locked_until < now())
          AND updated_at < now() - interval '6 minutes'
        LIMIT 20`,
    );
    for (const { id } of stale) await refund(id, 'SUBMIT_INTERRUPTED', 'Reservation was never submitted.');
  } catch (error) {
    logger.error({ err: error }, 'Generation worker tick failed');
  } finally {
    ticking = false;
  }
}

export function kickGeneration(id) {
  setImmediate(() => {
    submit(id).catch((error) => logger.error({ generationId: id, err: error }, 'Generation submit crashed'));
  });
}

export function startGenerationWorker() {
  const timer = setInterval(runWorkerOnce, config.magicHour.pollIntervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
