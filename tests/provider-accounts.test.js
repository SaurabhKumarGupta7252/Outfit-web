import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { credentialHealth, eligibleAccount, presentAccount } from '../src/services/provider-accounts.js';
import { withProviderCredential, providerApiKey } from '../src/services/provider-credential-context.js';
import { encryptProviderSecret, decryptProviderSecret } from '../src/security/provider-secrets.js';

test('concurrent jobs keep their own provider credentials', async () => {
  const read = (provider, apiKey) => withProviderCredential({ provider, apiKey }, async () => {
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(providerApiKey(provider, 'UNUSED'), apiKey);
    assert.throws(() => providerApiKey(provider === 'youcam' ? 'magic_hour' : 'youcam', 'UNUSED'), /mismatch/);
  });
  await Promise.all([read('youcam', 'first'), read('youcam', 'second'), read('magic_hour', 'third')]);
  assert.equal(providerApiKey('youcam', 'UNUSED'), undefined);
});

test('stored credentials round-trip without storing plaintext', () => {
  const previous = process.env.PROVIDER_KEYS_ENCRYPTION_KEY;
  try {
    process.env.PROVIDER_KEYS_ENCRYPTION_KEY = randomBytes(32).toString('hex');
    const encoded = encryptProviderSecret('sample-provider-key');
    assert.ok(!encoded.includes('sample-provider-key'));
    assert.equal(decryptProviderSecret(encoded), 'sample-provider-key');
    delete process.env.PROVIDER_KEYS_ENCRYPTION_KEY;
    assert.throws(() => encryptProviderSecret('value'), /PROVIDER_KEYS_ENCRYPTION_KEY/);
  } finally {
    if (previous === undefined) delete process.env.PROVIDER_KEYS_ENCRYPTION_KEY;
    else process.env.PROVIDER_KEYS_ENCRYPTION_KEY = previous;
  }
});

test('only definite credential failures quarantine a key', () => {
  assert.equal(credentialHealth({ status: 402 }), 'exhausted');
  assert.equal(credentialHealth({ code: 'CreditInsufficiency' }), 'exhausted');
  assert.equal(credentialHealth({ code: 'insufficient_credits' }), 'exhausted');
  assert.equal(credentialHealth({ status: 401 }), 'invalid');
  for (const status of [403, 429, 500, 503]) assert.equal(credentialHealth({ status }), null);
});

test('disabled, deleted and depleted accounts cannot receive new jobs', () => {
  assert.ok(eligibleAccount({ enabled: true, health: 'unknown' }));
  assert.ok(eligibleAccount({ enabled: true, health: 'ready' }));
  assert.equal(eligibleAccount({ enabled: false, health: 'ready' }), false);
  assert.equal(eligibleAccount({ enabled: true, health: 'exhausted' }), false);
  assert.equal(eligibleAccount({ enabled: true, health: 'invalid' }), false);
  assert.equal(eligibleAccount({ enabled: true, health: 'ready', deleted_at: new Date() }), false);
});

test('account responses expose masked hints and no stored credentials', () => {
  const result = presentAccount({ api_key_encrypted: 'private-ciphertext', secret_key_encrypted: 'private-secret', key_hint: '••••abcd', credits: '12.5' });
  assert.equal(result.credits, 12.5);
  assert.equal(result.hasSecret, true);
  assert.equal(result.keyHint, '••••abcd');
  assert.equal(JSON.stringify(result).includes('private'), false);
});
