import { query, withTransaction } from '../db/index.js';
import { encryptProviderSecret, decryptProviderSecret } from '../security/provider-secrets.js';
import { withProviderCredential } from './provider-credential-context.js';
import * as magicHour from './magic-hour.js';
import * as youcam from './youcam.js';
import { notFound } from '../utils/errors.js';

const envKeys = { magic_hour: 'MAGIC_HOUR_API_KEY', youcam: 'YOUCAM_API_KEY' };
export function credentialHealth(error) {
  if (error.status === 402 || ['CreditInsufficiency', 'insufficient_credits'].includes(error.code)) return 'exhausted';
  if (error.status === 401 || error.code === 'InvalidAccessToken') return 'invalid';
  return null;
}
export function eligibleAccount(row) {
  return row.enabled && !row.deleted_at && !['exhausted', 'invalid'].includes(row.health);
}
export function presentAccount(row) {
  return {
    id: row.id, provider: row.provider, accountName: row.account_name, keyHint: row.key_hint,
    hasSecret: Boolean(row.secret_key_encrypted), enabled: row.enabled, priority: row.priority,
    health: row.health, credits: row.credits === null ? null : Number(row.credits),
    creditsCheckedAt: row.credits_checked_at, lastError: row.last_error,
    lastUsedAt: row.last_used_at, createdAt: row.created_at,
  };
}
export async function accountInventory() {
  const { rows } = await query('SELECT * FROM provider_accounts ORDER BY priority, created_at, id');
  return Object.keys(envKeys).map((provider) => {
    const all = rows.filter((r) => r.provider === provider);
    const active = all.find(eligibleAccount);
    return {
      provider, activeAccountId: active?.id || null,
      environmentFallback: !all.length && Boolean(process.env[envKeys[provider]]),
      accounts: all.filter((r) => !r.deleted_at).map((r) => ({ ...presentAccount(r), active: r.id === active?.id })),
    };
  });
}
export async function candidates(provider) {
  const { rows } = await query('SELECT * FROM provider_accounts WHERE provider = $1 ORDER BY priority, created_at, id', [provider]);
  if (!rows.length && process.env[envKeys[provider]]) return [{ provider, id: null }];
  return rows.filter(eligibleAccount).map((r) => ({ provider, id: r.id }));
}
export async function resolveCredential(provider, id) {
  if (!id) {
    const apiKey = process.env[envKeys[provider]];
    if (!apiKey) throw new Error('Original environment credential is unavailable.');
    return { provider, apiKey };
  }
  // Archived/disabled accounts remain readable for jobs already submitted with them.
  const { rows: [row] } = await query('SELECT * FROM provider_accounts WHERE id = $1 AND provider = $2', [id, provider]);
  if (!row) throw new Error('Original provider credential is unavailable.');
  return { provider, apiKey: decryptProviderSecret(row.api_key_encrypted) };
}
export async function useCredential(provider, id, fn) {
  const credential = await resolveCredential(provider, id);
  try {
    return await withProviderCredential(credential, fn);
  } catch (error) {
    if (typeof error.message === 'string') error.message = error.message.split(credential.apiKey).join('[redacted]');
    if (typeof error.code === 'string') error.code = error.code.split(credential.apiKey).join('[redacted]');
    throw error;
  }
}
export async function markAccountFailure(id, error) {
  const health = credentialHealth(error);
  if (!id || !health) return;
  await query('UPDATE provider_accounts SET health = $2, last_error = $3, updated_at = now() WHERE id = $1',
    [id, health, `Provider refused credential: ${health} (${error.code || error.status}).`]);
}
export async function createAccount(data) {
  const { rows: [row] } = await query(
    `INSERT INTO provider_accounts (provider, account_name, api_key_encrypted, secret_key_encrypted, key_hint, enabled, priority)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [data.provider, data.accountName || 'Unnamed account', encryptProviderSecret(data.apiKey),
      data.secretKey ? encryptProviderSecret(data.secretKey) : null, `••••${data.apiKey.slice(-4)}`, data.enabled ?? true, data.priority ?? 100]);
  return presentAccount(row);
}
export async function updateAccount(id, data) {
  return withTransaction(async (client) => {
    const { rows: [old] } = await client.query('SELECT * FROM provider_accounts WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [id]);
    if (!old) throw notFound('Provider account not found.');
    if (data.apiKey || data.secretKey !== undefined) {
      // Credential rotation creates an immutable version; in-flight jobs keep the old row.
      await client.query('UPDATE provider_accounts SET deleted_at = now(), enabled = false WHERE id = $1', [id]);
      const { rows: [row] } = await client.query(
        `INSERT INTO provider_accounts (provider, account_name, api_key_encrypted, secret_key_encrypted, key_hint, enabled, priority)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [old.provider, data.accountName ?? old.account_name,
          data.apiKey ? encryptProviderSecret(data.apiKey) : old.api_key_encrypted,
          data.secretKey === undefined ? old.secret_key_encrypted : data.secretKey ? encryptProviderSecret(data.secretKey) : null,
          data.apiKey ? `••••${data.apiKey.slice(-4)}` : old.key_hint,
          data.enabled ?? old.enabled, data.priority ?? old.priority]);
      return presentAccount(row);
    }
    const { rows: [row] } = await client.query(
      `UPDATE provider_accounts SET account_name = $2, enabled = $3, priority = $4, updated_at = now() WHERE id = $1 RETURNING *`,
      [id, data.accountName ?? old.account_name, data.enabled ?? old.enabled, data.priority ?? old.priority]);
    return presentAccount(row);
  });
}
export async function deleteAccount(id) {
  const { rowCount } = await query('UPDATE provider_accounts SET deleted_at = now(), enabled = false, updated_at = now() WHERE id = $1 AND deleted_at IS NULL', [id]);
  if (!rowCount) throw notFound('Provider account not found.');
}
export async function refreshAccount(id) {
  const { rows: [row] } = await query('SELECT * FROM provider_accounts WHERE id = $1 AND deleted_at IS NULL', [id]);
  if (!row) throw notFound('Provider account not found.');
  try {
    const result = await useCredential(row.provider, id, () => row.provider === 'magic_hour' ? magicHour.getAccount() : youcam.getCredits());
    const raw = row.provider === 'magic_hour' ? result?.credits : result?.total;
    const credits = raw === null || raw === undefined ? NaN : Number(raw);
    if (!Number.isFinite(credits) || credits < 0) throw new Error('Invalid balance response');
    const name = row.provider === 'magic_hour' && typeof result?.email === 'string' ? result.email.slice(0, 160) : null;
    await query(`UPDATE provider_accounts SET credits = $2, credits_checked_at = now(), health = $3,
      last_error = NULL, account_name = CASE WHEN account_name = 'Unnamed account' THEN COALESCE($4, account_name) ELSE account_name END,
      updated_at = now() WHERE id = $1`, [id, credits, credits === 0 ? 'exhausted' : 'ready', name]);
  } catch (error) {
    // Never store provider response text: it can echo credentials or request contents.
    const health = credentialHealth(error);
    await query('UPDATE provider_accounts SET last_error = $2, health = COALESCE($3, health), updated_at = now() WHERE id = $1',
      [id, `Balance refresh failed${error.status ? ` (HTTP ${error.status})` : ''}. Check credentials and provider availability.`, health]);
  }
  const { rows: [fresh] } = await query('SELECT * FROM provider_accounts WHERE id = $1', [id]);
  return presentAccount(fresh);
}
