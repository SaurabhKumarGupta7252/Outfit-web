import sharp from 'sharp';
import { candidates, credentialHealth } from './provider-accounts.js';
import * as magicHour from './magic-hour.js';
import * as youcam from './youcam.js';
import { getSetting } from './settings.js';
import { fetchImageAsJpeg } from '../modules/images/images.service.js';

// The image providers that can run an outfit generation, behind one shape:
//   submit({ person, garment, garmentType, name }) -> { id, creditsCharged }
//   status(projectId) -> { state: queued|rendering|complete|failed, url, creditsCharged, failure }
//   failure(error)    -> { code, detail, fallback }
// `fallback` says whether another provider should be tried for the same generation. The
// user's reservation stays the same throughout, so a switch never charges twice.
//
// Routing comes from the `generation_provider` setting:
//   { mode: 'forced', forcedProvider }   only that provider, no fallback
//   { mode: 'priority', priority: [...] } in that order, falling back on provider failures
// Providers without an API key are skipped.

export const providerIds = ['magic_hour', 'youcam'];
export const providerLabels = { magic_hour: 'Magic Hour', youcam: 'YouCam' };

// Content-policy refusals would be refused again by another model.
const contentCodes = new Set(['error_nsfw_content_detected', 'exceed_nsfw_retry_limits']);

function submitFailure(error, { uncertain, unavailable, rejected }) {
  const detail = `${error.code || ''} ${error.message}`.trim();
  if (uncertain) return { code: 'PROVIDER_SUBMIT_UNCERTAIN', detail, fallback: true };
  if (unavailable) return { code: 'PROVIDER_UNAVAILABLE', detail, fallback: true };
  if (contentCodes.has(error.code)) return { code: 'PROVIDER_REJECTED', detail, fallback: false };
  if (rejected) return { code: 'PROVIDER_REJECTED', detail, fallback: true };
  return { code: 'PROVIDER_ERROR', detail, fallback: true };
}

const magicHourProvider = {
  id: 'magic_hour',
  configured: () => Boolean(process.env.MAGIC_HOUR_API_KEY),

  async submit({ person, garment, garmentType, name }) {
    const [personPath, garmentPath] = await Promise.all([
      magicHour.uploadImage(person.body, person.extension),
      magicHour.uploadImage(garment.body, garment.extension),
    ]);
    return magicHour.createClothesChange({ personFilePath: personPath, garmentFilePath: garmentPath, garmentType, name });
  },

  async status(projectId) {
    const project = await magicHour.getImageProject(projectId);
    const base = { creditsCharged: project.creditsCharged, url: project.downloads[0]?.url || null };
    if (project.status === 'complete') return { ...base, state: 'complete' };
    if (project.status === 'rendering') return { ...base, state: 'rendering' };
    if (project.status === 'error') {
      const code = project.error?.code || '';
      return {
        ...base,
        state: 'failed',
        failure: {
          code: 'PROVIDER_ERROR',
          detail: `${code} ${project.error?.message || ''}`.trim(),
          providerErrorCode: code,
          retryNextKey: Boolean(credentialHealth({ code })),
          fallback: !contentCodes.has(code),
        },
      };
    }
    if (project.status === 'canceled') {
      return { ...base, state: 'failed', failure: { code: 'PROVIDER_CANCELED', detail: 'Canceled at the provider.', fallback: true } };
    }
    return { ...base, state: 'queued' };
  },

  failure(error) {
    const known = error instanceof magicHour.MagicHourError;
    return submitFailure(error, {
      uncertain: known && error.uncertain,
      unavailable: known && ([401, 402, 403, 429].includes(error.status) || error.code === 'not_configured'),
      rejected: known && (error.status === 400 || error.status === 422),
    });
  },
};

// Magic Hour's garment types mapped to YouCam's garment_category.
const youcamCategories = { entire_outfit: 'full_body', upper_body: 'upper_body', lower_body: 'lower_body' };

const youcamProvider = {
  id: 'youcam',
  configured: () => Boolean(process.env.YOUCAM_API_KEY),

  async submit({ person, garment, garmentType }) {
    // Convert only YouCam's copy. Keep the original bytes for storage and fallback.
    const reference = garment.extension === 'webp'
      ? {
          body: await sharp(garment.body, { limitInputPixels: 40_000_000 })
            .autoOrient().flatten({ background: 'white' }).jpeg({ quality: 92 }).toBuffer(),
          extension: 'jpg',
        }
      : garment;
    const personBody = person.extension === 'webp' ? await fetchImageAsJpeg(person.image) : person.body;
    const personExtension = person.extension === 'webp' ? 'jpg' : person.extension;
    const [srcFileId, refFileId] = await Promise.all([
      youcam.uploadImage(personBody, personExtension),
      youcam.uploadImage(reference.body, reference.extension),
    ]);
    const task = await youcam.createClothesTask({
      srcFileId,
      refFileId,
      garmentCategory: youcamCategories[garmentType] || 'auto',
    });
    return { id: task.id, creditsCharged: null };
  },

  async status(taskId) {
    const task = await youcam.getClothesTask(taskId);
    if (task.status === 'success') return { state: 'complete', url: task.url, creditsCharged: null };
    if (task.status === 'error') {
      return {
        state: 'failed',
        url: null,
        creditsCharged: null,
        failure: {
          code: contentCodes.has(task.error) ? 'PROVIDER_REJECTED' : 'PROVIDER_ERROR',
          detail: `${task.error || ''} ${task.errorMessage || ''}`.trim(),
          providerErrorCode: task.error,
          retryNextKey: Boolean(credentialHealth({ code: task.error })),
          fallback: !contentCodes.has(task.error),
        },
      };
    }
    return { state: 'rendering', url: null, creditsCharged: null };
  },

  failure(error) {
    const known = error instanceof youcam.YouCamError;
    return submitFailure(error, {
      uncertain: known && error.uncertain,
      unavailable: known && (
        [401, 402, 403, 429].includes(error.status)
        || ['not_configured', 'CreditInsufficiency', 'InvalidAccessToken'].includes(error.code)),
      rejected: known && (error.status === 400 || error.status === 422 || error.code === 'unsupported_format'),
    });
  },
};

const providers = { magic_hour: magicHourProvider, youcam: youcamProvider };

export function getProvider(id) {
  return providers[id] || null;
}

export function isConfigured(id) {
  return Boolean(providers[id]?.configured());
}

/** Providers to use, best first, before skipping unconfigured ones. */
export function routingOrder(routing) {
  if (routing.mode === 'forced' && providers[routing.forcedProvider]) return [routing.forcedProvider];
  const order = (Array.isArray(routing.priority) ? routing.priority : []).filter((id) => providers[id]);
  for (const id of providerIds) if (!order.includes(id)) order.push(id);
  return order;
}

/** Configured providers for a new attempt, in order, given the setting. */
export async function providerPlan() {
  const routing = await getSetting('generation_provider');
  const order = routingOrder(routing);
  const available = await Promise.all(order.map(async (id) => (await candidates(id)).length > 0));
  return order.filter((id, index) => available[index]);
}

/** The next provider for a generation, skipping those already tried, or null. */
export async function nextProvider(attempts = []) {
  const tried = new Set(attempts.map((attempt) => attempt.provider));
  return (await providerPlan()).find((id) => !tried.has(id)) || null;
}

/** Key failover is allowed only after a definite credential rejection. Other failures
 * exhaust that provider for this generation, preventing duplicate uncertain submissions. */
export async function nextProviderAccount(attempts = []) {
  const routing = await getSetting('generation_provider');
  for (const provider of routingOrder(routing)) {
    const tried = attempts.filter((a) => a.provider === provider);
    if (tried.some((a) => !a.retryNextKey)) continue;
    const available = await candidates(provider);
    const next = available.find((a) => !tried.some((t) => (t.accountId || null) === a.id));
    if (next) return next;
  }
  return null;
}
