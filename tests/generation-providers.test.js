import test from 'node:test';
import assert from 'node:assert/strict';
import { getProvider, routingOrder } from '../src/services/generation-providers.js';
import { MagicHourError } from '../src/services/magic-hour.js';
import { YouCamError } from '../src/services/youcam.js';

test('forced mode uses only the forced provider', () => {
  assert.deepEqual(routingOrder({ mode: 'forced', forcedProvider: 'youcam', priority: ['magic_hour', 'youcam'] }), ['youcam']);
});

test('priority mode keeps the admin order and appends missing providers', () => {
  assert.deepEqual(routingOrder({ mode: 'priority', priority: ['youcam', 'magic_hour'] }), ['youcam', 'magic_hour']);
  assert.deepEqual(routingOrder({ mode: 'priority', priority: ['youcam'] }), ['youcam', 'magic_hour']);
  assert.deepEqual(routingOrder({ mode: 'priority', priority: ['nope'] }), ['magic_hour', 'youcam']);
});

test('out of credits and outages fall back', () => {
  const yc = getProvider('youcam');
  assert.deepEqual(
    pick(yc.failure(new YouCamError('no units', { status: 400, code: 'CreditInsufficiency' }))),
    { code: 'PROVIDER_UNAVAILABLE', fallback: true },
  );
  assert.deepEqual(pick(yc.failure(new YouCamError('busy', { status: 429 }))), { code: 'PROVIDER_UNAVAILABLE', fallback: true });
  assert.deepEqual(pick(yc.failure(new YouCamError('down', { status: 503, uncertain: true }))), { code: 'PROVIDER_SUBMIT_UNCERTAIN', fallback: true });

  const mh = getProvider('magic_hour');
  assert.deepEqual(pick(mh.failure(new MagicHourError('pay', { status: 402 }))), { code: 'PROVIDER_UNAVAILABLE', fallback: true });
  assert.deepEqual(pick(mh.failure(new MagicHourError('bad', { status: 422 }))), { code: 'PROVIDER_REJECTED', fallback: true });
});

test('content-policy refusals do not fall back', () => {
  const yc = getProvider('youcam');
  assert.equal(yc.failure(new YouCamError('nsfw', { status: 400, code: 'error_nsfw_content_detected' })).fallback, false);
});

function pick({ code, fallback }) {
  return { code, fallback };
}
