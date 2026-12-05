/**
 * Tests for the home banner helpers that need no database or Cloudinary.
 *
 * Run:  npm test
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { bannerBody, bannerImageUrl, normalizeAction, presentAdminBanner, presentBanner, slotParams } from '../src/modules/banners/banners.service.js';

const uuid = '3f1c2a4e-9b7d-4c1a-8e2f-0a1b2c3d4e5f';

const row = {
  id: 'b1', slot: 2, title: 'Festive edit', subtitle: null, cta_label: 'Try it on',
  action_type: 'category', action_value: uuid, is_active: true,
  image_public_id: 'outfit-api/uploads/abc', image_format: 'jpg', image_mime_type: 'image/jpeg',
  image_width: 1200, image_height: 675, image_updated_at: '2026-12-04T10:00:00.000Z', updated_at: '2026-12-04T10:00:00.000Z',
  action_label: 'Sarees',
};

describe('normalizeAction', () => {
  it('drops the value when there is no action', () => {
    assert.deepEqual(normalizeAction('none', 'anything'), { actionType: 'none', actionValue: null });
  });

  it('accepts https links and rejects other schemes', () => {
    assert.equal(normalizeAction('url', ' https://example.com/offer ').actionValue, 'https://example.com/offer');
    assert.throws(() => normalizeAction('url', 'http://example.com'), /https/);
    assert.throws(() => normalizeAction('url', 'javascript:alert(1)'), /https/);
    assert.throws(() => normalizeAction('url', 'not a url'), /https/);
  });

  it('needs a uuid for category and template actions', () => {
    assert.equal(normalizeAction('category', uuid).actionValue, uuid);
    assert.throws(() => normalizeAction('template', '12'), /not valid/);
    assert.throws(() => normalizeAction('category', ''), /Choose a category/);
  });
});

describe('banner validation schemas', () => {
  it('only allows slots 1 to 4', () => {
    assert.equal(slotParams.parse({ slot: '4' }).slot, 4);
    assert.equal(slotParams.safeParse({ slot: '0' }).success, false);
    assert.equal(slotParams.safeParse({ slot: '5' }).success, false);
  });

  it('turns empty strings into null and rejects unknown fields', () => {
    assert.equal(bannerBody.parse({ title: '  ' }).title, null);
    assert.equal(bannerBody.safeParse({ image: 'x' }).success, false);
    assert.equal(bannerBody.safeParse({ actionType: 'deeplink' }).success, false);
    assert.equal(bannerBody.safeParse({ title: 'x'.repeat(81) }).success, false);
  });
});

describe('presenting banners', () => {
  it('versions the image url so a new upload is not served from cache', () => {
    assert.equal(bannerImageUrl(row), `/api/v1/home/banners/2/image?v=${Date.parse(row.image_updated_at)}`);
    assert.equal(bannerImageUrl({ ...row, image_public_id: null }), null);
  });

  it('gives the app no storage details', () => {
    const app = presentBanner(row);
    assert.deepEqual(Object.keys(app).sort(), ['action', 'ctaLabel', 'imageHeight', 'imageUrl', 'imageWidth', 'slot', 'subtitle', 'title', 'updatedAt']);
    assert.deepEqual(app.action, { type: 'category', value: uuid });
    assert.equal(JSON.stringify(app).includes('outfit-api/uploads'), false);
  });

  it('adds state and the target name for the admin panel', () => {
    const admin = presentAdminBanner(row);
    assert.equal(admin.isActive, true);
    assert.equal(admin.hasImage, true);
    assert.equal(admin.actionLabel, 'Sarees');
  });
});
