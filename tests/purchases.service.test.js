import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { z } from 'zod';
import { accountTag, interpretPlayPurchase, packFields, reversalSplit, verifyBody } from '../src/modules/purchases/purchases.service.js';
import { parseServiceAccount } from '../src/services/google-play.js';

describe('interpretPlayPurchase', () => {
  it('maps Google purchase states', () => {
    assert.equal(interpretPlayPurchase({ purchaseState: 0 }, 7).state, 'purchased');
    assert.equal(interpretPlayPurchase({ purchaseState: 2 }, 7).state, 'pending');
    assert.equal(interpretPlayPurchase({ purchaseState: 1 }, 7).code, 'PURCHASE_CANCELLED');
    assert.equal(interpretPlayPurchase({}, 7).code, 'PURCHASE_UNKNOWN');
  });

  it('rejects a purchase tagged with another account', () => {
    assert.equal(interpretPlayPurchase({ purchaseState: 0, obfuscatedExternalAccountId: accountTag(7) }, 7).state, 'purchased');
    assert.equal(interpretPlayPurchase({ purchaseState: 0, obfuscatedExternalAccountId: accountTag(8) }, 7).code, 'ACCOUNT_MISMATCH');
  });
});

describe('reversalSplit', () => {
  it('takes purchased credits first, then free, never below zero', () => {
    assert.deepEqual(reversalSplit({ purchased_balance: 100, free_balance: 5 }, 50), { fromPurchased: 50, fromFree: 0, total: 50, shortfall: 0 });
    assert.deepEqual(reversalSplit({ purchased_balance: 30, free_balance: 5 }, 50), { fromPurchased: 30, fromFree: 5, total: 35, shortfall: 15 });
    assert.deepEqual(reversalSplit({ purchased_balance: 0, free_balance: 0 }, 50), { fromPurchased: 0, fromFree: 0, total: 0, shortfall: 50 });
  });
});

describe('validation', () => {
  const pack = z.object(packFields).strict();
  it('accepts Play-style product IDs and normalises case', () => {
    assert.equal(pack.parse({ productId: 'Credits_50', name: '50 credits', credits: 50 }).productId, 'credits_50');
    assert.equal(pack.safeParse({ productId: 'credits 50', name: 'x', credits: 50 }).success, false);
    assert.equal(pack.safeParse({ productId: 'credits_50', name: 'x', credits: 0 }).success, false);
  });
  it('needs a product and a token to verify', () => {
    assert.equal(verifyBody.safeParse({ productId: 'credits_50' }).success, false);
    assert.equal(verifyBody.safeParse({ productId: 'credits_50', purchaseToken: 'a'.repeat(40) }).success, true);
  });
});

describe('parseServiceAccount', () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 1024 });
  const key = { client_email: 'svc@p.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
  it('reads raw JSON and base64 JSON', () => {
    assert.equal(parseServiceAccount(JSON.stringify(key)).email, key.client_email);
    assert.equal(parseServiceAccount(Buffer.from(JSON.stringify(key)).toString('base64')).email, key.client_email);
    assert.equal(parseServiceAccount(''), null);
  });
  it('rejects a key without the private key', () => {
    assert.throws(() => parseServiceAccount(JSON.stringify({ client_email: 'x' })));
  });
});
