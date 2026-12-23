import { config } from '../config/env.js';
import { query } from '../db/index.js';
import { supportDefaults } from './support-settings.js';

// Business settings live in app_settings so they can change without a deploy.
const defaults = {
  support: supportDefaults,
  free_credits: { amount: 25 },
  generation_cost: { credits: 2 },
  free_grant_limits: { maxGrantsPerIpPerDay: 3 },
  generation_limits: { timeoutMinutes: 10, maxUploadBytes: 10 * 1024 * 1024 },
  app_version: { minVersion: '1.0.0', latestVersion: '1.0.0' },
  maintenance: { enabled: false, message: 'We are upgrading. Back shortly.' },
  ad_reward: { credits: 2, cooldownSeconds: 60, maxPerDay: 10 },
  // Ads stay off in production until the production AdMob setup is finished; the admin can
  // switch them on from Settings without a deploy. Non-production keeps them on for testing.
  ads: { enabled: !config.isProduction },
  // mode 'forced' uses only forcedProvider; mode 'priority' tries providers in order and
  // falls back to the next one when a provider fails.
  generation_provider: { mode: 'priority', forcedProvider: 'magic_hour', priority: ['magic_hour', 'youcam'] },
};

const cacheTtlMs = 30 * 1000;
let cache = { loadedAt: 0, values: {} };

export async function getSetting(key) {
  if (Date.now() - cache.loadedAt > cacheTtlMs) {
    const { rows } = await query('SELECT setting_key, setting_value FROM app_settings');
    cache = { loadedAt: Date.now(), values: Object.fromEntries(rows.map((row) => [row.setting_key, row.setting_value])) };
  }
  return { ...defaults[key], ...cache.values[key] };
}

export function clearSettingsCache() {
  cache = { loadedAt: 0, values: {} };
}
