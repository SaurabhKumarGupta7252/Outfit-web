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

test('YouCam gets JPEG bytes for WebP garments and passes JPEG/PNG through unchanged', async (t) => {
  const { default: sharp } = await import('sharp');
  const originalKey = process.env.YOUCAM_API_KEY;
  process.env.YOUCAM_API_KEY = 'test-only';
  t.after(() => {
    if (originalKey === undefined) delete process.env.YOUCAM_API_KEY;
    else process.env.YOUCAM_API_KEY = originalKey;
  });
  const files = [];
  const uploads = new Map();
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (options.method === 'PUT') {
      uploads.set(url, options.body);
      return new Response(null);
    }
    const body = JSON.parse(options.body);
    if (url.endsWith('/file')) {
      const id = String(files.push(body.files[0]));
      return Response.json({ data: { files: [{ file_id: id, requests: [{ url: id }] }] } });
    }
    return Response.json({ data: { task_id: body.ref_file_id } });
  });
  const input = sharp({ create: { width: 32, height: 48, channels: 4, background: 'transparent' } });
  const person = { extension: 'jpg', body: await input.clone().jpeg().toBuffer() };
  for (const extension of ['webp', 'png', 'jpg']) {
    const body = await input.clone().toFormat(extension === 'jpg' ? 'jpeg' : extension).toBuffer();
    const garment = { body: Buffer.from(body), extension };
    const { id } = await getProvider('youcam').submit({ person, garment, garmentType: 'entire_outfit' });
    const sent = uploads.get(id);
    const format = extension === 'png' ? 'png' : 'jpeg';
    assert.equal(files[Number(id) - 1].content_type, 'image/' + format);
    assert.equal(files[Number(id) - 1].file_size, sent.length);
    const metadata = await sharp(sent).metadata();
    assert.deepEqual([metadata.format, metadata.width, metadata.height], [format, 32, 48]);
    if (extension !== 'webp') assert.deepEqual(sent, body);
    assert.deepEqual(garment, { body, extension });
  }
});
