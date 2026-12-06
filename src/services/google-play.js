import { createSign } from 'node:crypto';
import { config } from '../config/env.js';

// Minimal Google Play Developer API client (androidpublisher v3), using a service account.
// No SDK: the OAuth token is a self-signed JWT exchanged at Google's token endpoint.
//   GET purchases/products/{productId}/tokens/{token}   -> one in-app purchase
//   GET purchases/voidedpurchases                       -> refunded / charged-back purchases
// Docs: https://developers.google.com/android-publisher/api-ref/rest/v3/purchases.products

const API = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications';
const SCOPE = 'https://www.googleapis.com/auth/androidpublisher';

export class PlayError extends Error {
  constructor(message, { status = null, code = 'play_error' } = {}) {
    super(message);
    this.name = 'PlayError';
    this.status = status;
    this.code = code;
  }
}

/** Accepts the service account key as raw JSON or base64-encoded JSON. */
export function parseServiceAccount(raw) {
  if (!raw) return null;
  const text = raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
  const key = JSON.parse(text);
  if (!key.client_email || !key.private_key) throw new Error('Service account JSON needs client_email and private_key.');
  return { email: key.client_email, privateKey: key.private_key.replace(/\\n/g, '\n'), tokenUri: key.token_uri || 'https://oauth2.googleapis.com/token' };
}

let account;
function serviceAccount() {
  if (account === undefined) {
    try {
      account = parseServiceAccount(process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON);
    } catch (error) {
      account = null;
      throw new PlayError(`GOOGLE_PLAY_SERVICE_ACCOUNT_JSON is invalid: ${error.message}`, { code: 'not_configured' });
    }
  }
  if (!account || !config.googlePlay.packageName) {
    throw new PlayError('Google Play purchases are not configured on the server.', { code: 'not_configured' });
  }
  return account;
}

const b64url = (value) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');

let cachedToken = null;
async function accessToken() {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken.value;
  const sa = serviceAccount();
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64url({ alg: 'RS256', typ: 'JWT' })}.${b64url({ iss: sa.email, scope: SCOPE, aud: sa.tokenUri, iat: now, exp: now + 3600 })}`;
  const signature = createSign('RSA-SHA256').update(unsigned).sign(sa.privateKey).toString('base64url');

  const response = await fetch(sa.tokenUri, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${signature}` }),
    signal: AbortSignal.timeout(15000),
  }).catch((error) => { throw new PlayError(`Google sign-in failed: ${error.name}`, { code: 'network_error' }); });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.access_token) {
    throw new PlayError(`Google rejected the service account (${body.error || response.status}).`, { status: response.status, code: 'auth_failed' });
  }
  cachedToken = { value: body.access_token, expiresAt: Date.now() + (body.expires_in || 3600) * 1000 };
  return cachedToken.value;
}

async function playRequest(path, { method = 'GET', body, query: qs } = {}) {
  const token = await accessToken();
  let url = `${API}/${encodeURIComponent(config.googlePlay.packageName)}${path}`;
  if (qs) { const p = new URLSearchParams(qs); url += `?${p}`; }
  const opts = {
    method,
    headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
    signal: AbortSignal.timeout(20000),
  };
  if (body) { opts.body = JSON.stringify(body); opts.headers['content-type'] = 'application/json'; }
  const response = await fetch(url, opts)
    .catch((error) => { throw new PlayError(`Google Play request failed: ${error.name}`, { code: 'network_error' }); });
  const json = await response.json().catch(() => ({}));
  if (response.ok) return json;
  const message = json?.error?.message || `Google Play responded with ${response.status}.`;
  if (response.status === 404 || response.status === 410 || response.status === 400) {
    throw new PlayError(message, { status: response.status, code: 'invalid_token' });
  }
  if (response.status === 401 || response.status === 403) {
    throw new PlayError(message, { status: response.status, code: 'permission_denied' });
  }
  throw new PlayError(message, { status: response.status, code: 'play_error' });
}

async function playGet(path) { return playRequest(path); }

/** One in-app (one-time) purchase. */
export function getProductPurchase(productId, purchaseToken) {
  return playGet(`/purchases/products/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}`);
}

/** In-app purchases refunded, cancelled or charged back since startTimeMillis (max 30 days back). */
export async function listVoidedPurchases(startTimeMillis) {
  const items = [];
  let pageToken;
  do {
    const params = new URLSearchParams({ startTime: String(startTimeMillis), type: '0', maxResults: '1000' });
    if (pageToken) params.set('token', pageToken);
    const body = await playGet(`/purchases/voidedpurchases?${params}`);
    items.push(...(body.voidedPurchases || []));
    pageToken = body.tokenPagination?.nextPageToken;
  } while (pageToken);
  return items;
}

export function isPlayConfigured() {
  return Boolean(config.googlePlay.packageName && process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON);
}

// ─── In-app product management ──────────────────────────────────────────────
// Products created in Play Console's "In-app products" use the legacy
// inappproducts endpoint. The newer onetimeproducts endpoint is tried first
// and falls back to the legacy one automatically.

/** Reads an in-app product, trying the new API then falling back to legacy. */
export async function getInAppProduct(productId) {
  try {
    return { api: 'oneTimeProducts', data: await playRequest(`/oneTimeProducts/${encodeURIComponent(productId)}`) };
  } catch (err) {
    if (err.status !== 404) throw err;
  }
  return { api: 'inappproducts', data: await playRequest(`/inappproducts/${encodeURIComponent(productId)}`) };
}

/** Updates an in-app product via the legacy inappproducts endpoint. */
export function patchLegacyProduct(productId, product) {
  return playRequest(`/inappproducts/${encodeURIComponent(productId)}`, { method: 'PATCH', body: product });
}

/** Updates an in-app product via the new onetimeproducts endpoint. */
export function patchOneTimeProduct(productId, product, { updateMask, regionsVersion, latencyTolerance } = {}) {
  const qs = {};
  if (updateMask) qs.updateMask = updateMask;
  if (regionsVersion) qs['regionsVersion.version'] = regionsVersion;
  if (latencyTolerance) qs.latencyTolerance = latencyTolerance;
  return playRequest(`/oneTimeProducts/${encodeURIComponent(productId)}`, { method: 'PATCH', body: product, query: qs });
}

/** Converts a base price (Money) into region-specific prices. */
export function convertRegionPrices(price) {
  return playRequest('/pricing:convertRegionPrices', { method: 'POST', body: { price } });
}
