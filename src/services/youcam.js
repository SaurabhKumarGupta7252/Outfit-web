import { providerApiKey } from './provider-credential-context.js';
import { config } from '../config/env.js';

// Thin client for the YouCam (Perfect Corp) AI Clothes API, v2.0 with Bearer API keys.
// Only endpoints and fields from the official reference are used:
//   POST /s2s/v2.0/file                    -> data.files[].{file_id, requests[].{method, url, headers}}
//   PUT  <requests[].url>                  -> raw file bytes with the returned headers
//   POST /s2s/v2.0/task/cloth-v4           -> data.task_id
//   GET  /s2s/v2.0/task/cloth-v4/{task_id} -> data.{task_status, error, error_message, results.url}
// Errors look like { status, error, error_code } (error_code e.g. CreditInsufficiency,
// InvalidParameters, InvalidAccessToken). Only JPEG and PNG images are accepted.
// Docs: https://docs.perfectcorp.com/reference/ai_clothes

export class YouCamError extends Error {
  // uncertain = the request may have reached YouCam even though we got no usable answer.
  constructor(message, { status = null, code = null, uncertain = false } = {}) {
    super(message);
    this.name = 'YouCamError';
    this.status = status;
    this.code = code;
    this.uncertain = uncertain;
  }
}

function apiKey() {
  const key = providerApiKey('youcam', 'YOUCAM_API_KEY');
  if (!key) throw new YouCamError('YOUCAM_API_KEY is not set.', { code: 'not_configured' });
  return key;
}

async function request(method, path, body, { raw = false } = {}) {
  let response;
  try {
    response = await fetch(`${config.youcam.baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${apiKey()}`,
        accept: 'application/json',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(config.youcam.requestTimeoutMs),
    });
  } catch (error) {
    if (error instanceof YouCamError) throw error;
    throw new YouCamError(`YouCam request failed: ${error.name}`, { code: 'network_error', uncertain: true });
  }

  const text = await response.text().catch(() => '');
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON body */ }

  if (!response.ok) {
    throw new YouCamError(json?.error || `YouCam responded with ${response.status}.`, {
      status: response.status,
      code: json?.error_code || `http_${response.status}`,
      uncertain: response.status >= 500,
    });
  }
  return raw ? json : (json?.data ?? null);
}

const mimeByExtension = { jpg: 'image/jpeg', png: 'image/png' };

// Uploads one image and returns the file_id to use in a task.
export async function uploadImage(buffer, extension) {
  const contentType = mimeByExtension[extension];
  if (!contentType) throw new YouCamError(`YouCam does not accept ${extension} images.`, { code: 'unsupported_format' });

  const data = await request('POST', '/s2s/v2.0/file', {
    files: [{ content_type: contentType, file_name: `image.${extension}`, file_size: buffer.length }],
  });
  const file = data?.files?.[0];
  const upload = file?.requests?.[0];
  if (!file?.file_id || !upload?.url) {
    throw new YouCamError('YouCam did not return an upload URL.', { code: 'bad_upload_response' });
  }

  let put;
  try {
    put = await fetch(upload.url, {
      method: upload.method || 'PUT',
      headers: upload.headers || { 'Content-Type': contentType, 'Content-Length': String(buffer.length) },
      body: buffer,
      signal: AbortSignal.timeout(60000),
    });
  } catch (error) {
    throw new YouCamError(`Upload to YouCam failed: ${error.name}`, { code: 'upload_failed' });
  }
  if (!put.ok) throw new YouCamError(`Upload to YouCam failed with ${put.status}.`, { status: put.status, code: 'upload_failed' });
  return file.file_id;
}

// garmentCategory: full_body | upper_body | lower_body | shoes | outer | auto
export async function createClothesTask({ srcFileId, refFileId, garmentCategory }) {
  const data = await request('POST', `/s2s/v2.0/task/${config.youcam.clothTask}`, {
    src_file_id: srcFileId,
    ref_file_id: refFileId,
    garment_category: garmentCategory,
  });
  if (!data?.task_id) {
    throw new YouCamError('YouCam did not return a task id.', { code: 'bad_create_response', uncertain: true });
  }
  return { id: data.task_id };
}

// task_status is one of: running, success, error. The result URL is valid for 2 hours.
export async function getClothesTask(id) {
  const data = await request('GET', `/s2s/v2.0/task/${config.youcam.clothTask}/${encodeURIComponent(id)}`);
  const results = Array.isArray(data?.results) ? data.results[0] : data?.results;
  return {
    status: data?.task_status,
    url: results?.url || null,
    error: data?.error || null,
    errorMessage: data?.error_message || null,
  };
}

// Remaining units: GET /s2s/v1.0/client/credit -> results[].{type, amount_dec, expiry}.
export async function getCredits() {
  const json = await request('GET', '/s2s/v1.0/client/credit', null, { raw: true });
  if (!Array.isArray(json?.results)) throw new YouCamError('Invalid credit response.', { code: 'bad_credit_response' });
  const entries = json.results.map((r) => ({
    type: r.type,
    amount: Number(r.amount_dec ?? r.amount ?? 0),
    expiresAt: r.expiry ? new Date(r.expiry).toISOString() : null,
  }));
  return { total: entries.reduce((sum, e) => sum + e.amount, 0), entries };
}
