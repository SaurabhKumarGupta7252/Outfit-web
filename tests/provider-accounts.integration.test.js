import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';

// Use only an isolated database with all migrations applied. Never defaults to DATABASE_URL.
test('managed credentials, worker failover, history and admin authorization', { skip: !process.env.PROVIDER_TEST_DATABASE_URL }, async () => {
  process.env.NODE_ENV = 'test';
  process.env.TEST_DATABASE_URL = process.env.PROVIDER_TEST_DATABASE_URL;
  process.env.PROVIDER_KEYS_ENCRYPTION_KEY = randomBytes(32).toString('hex');
  process.env.AUTH_TOKEN_SECRET = 'isolated-provider-test-auth-secret-32-bytes';
  process.env.CLOUDINARY_CLOUD_NAME = 'test';
  process.env.CLOUDINARY_API_KEY = 'test';
  process.env.CLOUDINARY_API_SECRET = 'test';
  process.env.MAGIC_HOUR_API_KEY = 'environment-magic-key';
  process.env.YOUCAM_API_KEY = 'environment-youcam-key';
  const { query, pool } = await import('../src/db/index.js');
  const accounts = await import('../src/services/provider-accounts.js');
  const { nextProviderAccount } = await import('../src/services/generation-providers.js');
  const { clearSettingsCache } = await import('../src/services/settings.js');
  const { kickGeneration, runWorkerOnce } = await import('../src/modules/generations/generations.worker.js');
  const { createAccessToken } = await import('../src/security/access-token.js');
  const { createApp } = await import('../src/app.js');
  const { v2: cloudinary } = await import('cloudinary');
  const originalFetch = globalThis.fetch;
  const originalUpload = cloudinary.uploader.upload_stream;
  const calls = [];
  let pollState = 'running';
  const bytes = Buffer.from([255,216,255,0,0,0,0,0,0,0,0,0]);
  const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
  globalThis.fetch = async (url, options = {}) => {
    const path = String(url), key = options.headers?.authorization;
    calls.push({ path, key });
    if (path.includes('/v1/account')) return json({ credits: 123, email: 'provider@example.test' });
    if (path.includes('/client/credit')) return json({ results: [{ type: 'credit', amount_dec: 45 }] });
    if (path.includes('/v1/files/upload-urls')) return json({ items: [{ upload_url: 'https://mock.test/upload', file_path: 'image.jpg' }] });
    if (path.endsWith('/s2s/v2.0/file')) return json({ data: { files: [{ file_id: 'file', requests: [{ url: 'https://mock.test/upload' }] }] } });
    if (path.endsWith('/ai-clothes-changer') || path.endsWith('/task/cloth-v4')) {
      if (key?.includes('empty')) return path.endsWith('/ai-clothes-changer')
        ? json({ code: 'insufficient_credits', message: 'Insufficient credits' }, 402)
        : json({ error_code: 'CreditInsufficiency', error: 'Insufficient credits' }, 400);
      return path.endsWith('/ai-clothes-changer') ? json({ id: randomUUID(), credits_charged: 5 }) : json({ data: { task_id: randomUUID() } });
    }
    if (path.includes('/image-projects/')) return json({ status: pollState === 'complete' ? 'complete' : 'rendering', downloads: [{ url: 'https://mock.test/result' }], credits_charged: 5 });
    if (path.includes('/task/cloth-v4/')) return json({ data: { task_status: pollState === 'complete' ? 'success' : 'running', results: { url: 'https://mock.test/result' } } });
    if (path.startsWith('https://mock.test/') || path.startsWith('https://res.cloudinary.com/') || path.startsWith('https://api.cloudinary.com/')) return new Response(bytes);
    throw new Error(`Unexpected external request: ${new URL(path).origin}`);
  };
  cloudinary.uploader.upload_stream = (_options, callback) => new Writable({
    write(_chunk, _encoding, done) { done(); },
    final(done) { callback(null, { public_id: randomUUID(), format: 'jpg', bytes: bytes.length }); done(); },
  });
  let server;
  try {
    const { rows: [user] } = await query("INSERT INTO users (email, role) VALUES ($1, 'admin') RETURNING id", [`${randomUUID()}@example.test`]);
    const { rows: [wallet] } = await query("INSERT INTO wallets (owner_type, user_id, free_balance) VALUES ('user', $1, 20) RETURNING id", [user.id]);
    const { rows: [category] } = await query('INSERT INTO categories (name, slug) VALUES ($1,$2) RETURNING id', ['Test', randomUUID()]);
    const { rows: [template] } = await query("INSERT INTO templates (category_id, name, garment_image_path) VALUES ($1,'Test','https://mock.test/garment') RETURNING id", [category.id]);
    const { rows: [image] } = await query("INSERT INTO images (user_id, public_id, format, bytes) VALUES ($1,$2,'jpg',12) RETURNING id", [user.id, randomUUID()]);
    const generationIds = [];
    for (const provider of ['magic_hour', 'youcam']) {
      await query(`INSERT INTO app_settings (setting_key, setting_value) VALUES ('generation_provider',$1)
        ON CONFLICT (setting_key) DO UPDATE SET setting_value = $1`, [{ mode: 'forced', forcedProvider: provider }]);
      clearSettingsCache();
      const first = await accounts.createAccount({ provider, apiKey: `${provider}-empty`, priority: 1 });
      const second = await accounts.createAccount({ provider, apiKey: `${provider}-funded`, secretKey: 'optional-secret', priority: 2 });
      const refreshed = await accounts.refreshAccount(second.id);
      assert.equal(refreshed.credits, provider === 'magic_hour' ? 123 : 45);
      assert.equal(refreshed.accountName, provider === 'magic_hour' ? 'provider@example.test' : 'Unnamed account');
      assert.equal(JSON.stringify(refreshed).includes('optional-secret'), false);
      assert.equal(JSON.stringify(await accounts.accountInventory()).includes(`${provider}-funded`), false);
      assert.equal((await nextProviderAccount()).id, first.id);
      assert.equal(await nextProviderAccount([{ provider, accountId: first.id, retryNextKey: false }]), null);
      const { rows: [{ result }] } = await query('SELECT fn_reserve_generation($1,$2,NULL,$3,$4,2,$5,NULL) AS result', [wallet.id, user.id, template.id, image.id, randomUUID()]);
      generationIds.push(result.id);
      kickGeneration(result.id);
      let generation;
      for (let i = 0; i < 100; i++) {
        ({ rows: [generation] } = await query('SELECT * FROM generations WHERE id = $1', [result.id]));
        if (generation.status !== 'RESERVED') break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(generation.status, 'SUBMITTED');
      assert.equal(generation.provider_account_id, second.id);
      assert.equal(generation.actor_type_at_creation, 'user');
      assert.equal(generation.provider_attempts.length, 1);
      assert.equal(generation.provider_attempts[0].accountId, first.id);
      assert.equal(generation.provider_attempts[0].retryNextKey, true);
      assert.equal((await accounts.accountInventory()).find((p) => p.provider === provider).activeAccountId, second.id);
      const rotated = await accounts.updateAccount(second.id, { apiKey: `${provider}-replacement` });
      assert.notEqual(rotated.id, second.id);
      await accounts.deleteAccount(rotated.id);
      assert.equal((await accounts.candidates(provider)).length, 0, 'must not silently re-enable environment key');
      const before = calls.length;
      await runWorkerOnce();
      assert.equal(calls.slice(before).find((c) => c.path.includes('/image-projects/') || c.path.includes('/task/cloth-v4/'))?.key, `Bearer ${provider}-funded`);
      pollState = 'complete';
      await runWorkerOnce();
      pollState = 'running';
      const { rows: [finished] } = await query('SELECT * FROM generations WHERE id = $1', [result.id]);
      assert.equal(finished.status, 'COMPLETED');
      assert.ok(finished.output_image_id);
      const { rows: [transactions] } = await query('SELECT count(*)::int AS count FROM credit_transactions WHERE reference_id = $1', [result.id]);
      assert.equal(transactions.count, 1, 'exactly one debit across failover');
      await accounts.refreshAccount(first.id);
      assert.equal((await nextProviderAccount()).id, first.id, 'refresh recovers topped-up key');
      await accounts.updateAccount(first.id, { enabled: false });
    }
    const { rows: [balance] } = await query('SELECT free_balance FROM wallets WHERE id = $1', [wallet.id]);
    assert.equal(balance.free_balance, 16);
    // Exhaustion of the last key refunds once; guest identity survives later ownership changes.
    const empty = await accounts.createAccount({ provider: 'youcam', apiKey: 'youcam-last-empty', priority: 0 });
    const { rows: [guest] } = await query("INSERT INTO users(kind) VALUES ('guest') RETURNING id");
    const { rows: [{ result: failed }] } = await query('SELECT fn_reserve_generation($1,$2,NULL,$3,$4,2,$5,NULL) AS result', [wallet.id, guest.id, template.id, image.id, randomUUID()]);
    kickGeneration(failed.id);
    let failure;
    for (let i = 0; i < 100; i++) {
      ({ rows: [failure] } = await query('SELECT * FROM generations WHERE id = $1', [failed.id]));
      if (failure.status === 'REFUNDED') break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(failure.status, 'REFUNDED');
    assert.equal(failure.actor_type_at_creation, 'guest');
    assert.equal(failure.provider_account_id, empty.id);
    assert.match(failure.error_message, /Insufficient credits/);
    await query('UPDATE generations SET user_id = $2 WHERE id = $1', [failed.id, user.id]);
    await runWorkerOnce();
    const { rows: [refunded] } = await query('SELECT free_balance FROM wallets WHERE id = $1', [wallet.id]);
    assert.equal(refunded.free_balance, 16);
    const { rows: [refundCount] } = await query("SELECT count(*)::int AS count FROM credit_transactions WHERE reference_id = $1", [failed.id]);
    assert.equal(refundCount.count, 2, 'one debit and one refund');
    server = createApp().listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/v1/admin`;
    const headers = { authorization: `Bearer ${createAccessToken(user.id)}` };
    assert.equal((await originalFetch(`${base}/provider-accounts`)).status, 401);
    const list = await originalFetch(`${base}/generations?provider=youcam&status=COMPLETED`, { headers });
    assert.equal(list.status, 200);
    const body = await list.json();
    assert.ok(body.data.generations.some((g) => g.id === generationIds[1]));
    assert.ok(body.data.generations.every((g) => g.provider === 'youcam'));
    const detail = await (await originalFetch(`${base}/generations/${generationIds[0]}`, { headers })).json();
    assert.equal(detail.data.generation.actorTypeAtCreation, 'user');
    const guestDetail = await (await originalFetch(`${base}/generations/${failed.id}`, { headers })).json();
    assert.equal(guestDetail.data.generation.actorTypeAtCreation, 'guest');
    assert.equal(guestDetail.data.generation.userId, user.id);
    const guestHeaders = { authorization: `Bearer ${createAccessToken(guest.id)}` };
    assert.equal((await originalFetch(`${base}/provider-accounts`, { headers: guestHeaders })).status, 403);
    assert.ok(detail.data.generation.email);
    assert.ok(detail.data.generation.outputUrl);
    assert.equal(detail.data.generation.providerAttempts.length, 1);
    const createdResponse = await originalFetch(`${base}/provider-accounts`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'youcam', accountName: 'Managed through admin', apiKey: 'http-test-key', secretKey: 'optional-secret' }) });
    assert.equal(createdResponse.status, 201);
    const createdBody = await createdResponse.json();
    assert.equal(createdBody.data.account.credits, 45);
    assert.equal(JSON.stringify(createdBody).includes('http-test-key'), false);
    const httpId = createdBody.data.account.id;
    const patched = await originalFetch(`${base}/provider-accounts/${httpId}`, { method: 'PATCH', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false, accountName: 'Disabled account' }) });
    assert.equal((await patched.json()).data.account.enabled, false);
    assert.equal((await originalFetch(`${base}/provider-accounts/${httpId}`, { method: 'DELETE', headers })).status, 200);
    assert.equal((await originalFetch(`${base}/provider-accounts/no-id/refresh`, { method: 'POST', headers })).status, 400);
    await accounts.updateAccount(empty.id, { enabled: false });
    const funded = await accounts.createAccount({ provider: 'youcam', apiKey: 'guest-funded', priority: 0 });
    pollState = 'complete';
    await verifyGuestFlow({ api: base.slice(0, -6), request: originalFetch, query, bytes, template, runWorkerOnce,
      exhaust: () => accounts.updateAccount(funded.id, { apiKey: 'guest-empty' }) });
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    globalThis.fetch = originalFetch;
    cloudinary.uploader.upload_stream = originalUpload;
    await pool.end();
  }
});

async function verifyGuestFlow({ api, request, query, bytes, template, runWorkerOnce, exhaust }) {
  async function call(path, token, body, expected = 200, key = randomUUID()) {
    const headers = { 'Idempotency-Key': key };
    if (token) headers.authorization = 'Bearer ' + token;
    if (body && !(body instanceof FormData)) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(body);
    }
    const method = body ? 'POST' : 'GET';
    const response = await request(api + path, { method, headers, body });
    console.log(method, path, response.status);
    if (path.endsWith('/content') && response.ok) {
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
      return;
    }
    const result = await response.json();
    assert.equal(response.status, expected, JSON.stringify(result.error));
    return result.data ?? result.error;
  }
  const device = () => ({ installationUuid: randomUUID(), guestSecret: randomUUID() });
  const guest = device();
  const { accessToken: token, guest: session } = await call('/auth/guest', null, guest);
  await query('UPDATE wallets SET free_balance=10 WHERE guest_session_id=$1', [session.id]);
  await call('/auth/me', token);
  await call('/wallet', token);
  await call('/categories', token);
  await call('/templates', token);
  await call('/templates/' + template.id, token);
  const form = new FormData();
  form.append('image', new Blob([bytes], { type: 'image/jpeg' }), 'photo.jpg');
  const { image } = await call('/images/upload', token, form, 201);
  const data = { templateId: template.id, imageId: image.id, garmentType: 'auto' };
  const key = randomUUID();
  const start = await call('/generations', token, data, 202, key);
  const id = start.generation.id;
  assert.equal((await call('/generations', token, data, 200, key)).generation.id, id);
  await call('/images/' + image.id, token);
  await call('/images', token);
  async function waitFor(job, status) {
    for (let n = 0; n < 100; n++) {
      const { rows: [row] } = await query('SELECT status FROM generations WHERE id=$1', [job]);
      if (row.status === status) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.fail('Did not reach ' + status);
  }
  await waitFor(id, 'SUBMITTED');
  await runWorkerOnce();
  assert.equal((await call('/generations/' + id + '/status', token)).status, 'COMPLETED');
  const { generation } = await call('/generations/' + id, token);
  await call('/images/' + generation.output.imageId + '/content', token);
  assert.equal((await call('/generations', token)).generations[0].id, id);
  const other = (await call('/auth/guest', null, device())).accessToken;
  await call('/images/' + image.id, other, null, 404);
  await call('/generations/' + id, other, null, 404);
  const { rows: [legacy] } = await query(
    "INSERT INTO images(user_id,public_id,format,bytes) SELECT id,$2,'jpg',12 FROM users WHERE guest_session_id=$1 RETURNING id",
    [session.id, randomUUID()]);
  await call('/images/' + legacy.id, token);
  await call('/images/' + legacy.id, other, null, 404);
  assert.equal((await call('/generations', token, { ...data, templateId: randomUUID() }, 404)).code, 'TEMPLATE_NOT_FOUND');
  await query('UPDATE templates SET is_active=false WHERE id=$1', [template.id]);
  assert.equal((await call('/generations', token, data, 409)).code, 'TEMPLATE_UNAVAILABLE');
  await query('UPDATE templates SET is_active=true WHERE id=$1', [template.id]);
  await exhaust();
  const failed = await call('/generations', token, { ...data, imageId: legacy.id }, 202);
  await waitFor(failed.generation.id, 'REFUNDED');
  assert.equal((await call('/generations/' + failed.generation.id, token)).generation.creditsRefunded, 2);
  const { rows: [balance] } = await query('SELECT free_balance FROM wallets WHERE guest_session_id=$1', [session.id]);
  assert.equal(balance.free_balance, 8);
  const { accessToken: member } = await call('/auth/signup', null, { guest, email: randomUUID() + '@example.test', password: randomUUID() }, 201);
  await call('/generations/' + id, member);
  await call('/images/' + image.id, member);
  await call('/images/' + legacy.id, member);
  await call('/images/' + legacy.id, token, null, 404);
  await call('/generations/' + id, token, null, 404);
}
