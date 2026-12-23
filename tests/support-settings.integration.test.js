import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// Explicitly opt in with an isolated, migrated test database. Never use production.
test('admin-managed WhatsApp config is public only when enabled and leaves other settings unchanged', { skip: !process.env.SUPPORT_TEST_DATABASE_URL }, async () => {
  process.env.NODE_ENV = 'test';
  process.env.TEST_DATABASE_URL = process.env.SUPPORT_TEST_DATABASE_URL;
  process.env.AUTH_TOKEN_SECRET = 'isolated-support-config-test-secret-32-bytes';
  const { query, pool } = await import('../src/db/index.js');
  const { clearSettingsCache } = await import('../src/services/settings.js');
  const { createAccessToken } = await import('../src/security/access-token.js');
  const { createApp } = await import('../src/app.js');
  const { rows: previous } = await query("SELECT * FROM app_settings WHERE setting_key = 'support'");
  let server, userId;
  try {
    await query("DELETE FROM app_settings WHERE setting_key = 'support'");
    clearSettingsCache();
    const { rows: [user] } = await query("INSERT INTO users(email,role) VALUES ($1,'admin') RETURNING id", [`${randomUUID()}@example.test`]);
    userId = user.id;
    server = createApp().listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const headers = { authorization: `Bearer ${createAccessToken(userId)}`, 'content-type': 'application/json' };
    const get = async (path, options) => (await fetch(base + path, options)).json();
    const before = await get('/admin/settings', { headers });
    const storeBefore = await get('/store/config');
    const fallback = await get('/support/config');
    assert.deepEqual(fallback.data.support, { whatsappEnabled: false, whatsappNumber: '' });
    const update = (value, requestHeaders = headers) => fetch(base + '/admin/settings/support', { method: 'PATCH', headers: requestHeaders, body: JSON.stringify(value) });
    assert.equal((await update({ whatsappEnabled: true, whatsappNumber: '12025550123' }, { 'content-type': 'application/json' })).status, 401);
    assert.equal((await update({ whatsappEnabled: true, whatsappNumber: '' })).status, 400);
    assert.equal((await update({ whatsappEnabled: true, whatsappNumber: '+1 (202) 555-0123' })).status, 200);
    const enabled = await fetch(base + '/support/config');
    assert.equal(enabled.headers.get('cache-control'), 'no-store');
    assert.deepEqual((await enabled.json()).data.support, { whatsappEnabled: true, whatsappNumber: '12025550123' });
    assert.equal((await update({ whatsappEnabled: true, whatsappNumber: 'https://example.test' })).status, 400);
    assert.equal((await get('/support/config')).data.support.whatsappNumber, '12025550123');
    const after = await get('/admin/settings', { headers });
    delete before.data.settings.support;
    delete after.data.settings.support;
    assert.deepEqual(after.data.settings, before.data.settings);
    assert.deepEqual((await get('/store/config')).data, storeBefore.data);
    assert.equal((await update({ whatsappEnabled: false, whatsappNumber: '12025550123' })).status, 200);
    assert.deepEqual((await get('/support/config')).data.support, fallback.data.support);
    assert.equal((await get('/admin/settings', { headers })).data.settings.support.whatsappNumber, '12025550123');
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    await query("DELETE FROM app_settings WHERE setting_key = 'support'");
    if (previous[0]) await query('INSERT INTO app_settings(setting_key,setting_value,updated_at) VALUES ($1,$2,$3)', ['support', previous[0].setting_value, previous[0].updated_at]);
    if (userId) await query('DELETE FROM users WHERE id = $1', [userId]);
    clearSettingsCache();
    await pool.end();
  }
});
