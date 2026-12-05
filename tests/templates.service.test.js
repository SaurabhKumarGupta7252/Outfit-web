import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { presentTemplate } from '../src/modules/templates/templates.service.js';

const row = {
  id: 't1', category_id: 'c1', name: 'IMG_0042', description: null, preview_image_url: '/x',
  garment_type: 'entire_outfit', is_featured: false, display_order: 0, garment_image_path: 'https://secret',
};

describe('presentTemplate', () => {
  it('reports the premium flag, false until the column exists', () => {
    assert.equal(presentTemplate({ ...row, is_premium: true }).isPremium, true);
    assert.equal(presentTemplate(row).isPremium, false);
  });

  it('never sends the garment reference path to the app', () => {
    assert.equal('garmentImagePath' in presentTemplate(row), false);
    assert.equal(presentTemplate(row, { admin: true }).garmentImagePath, 'https://secret');
  });
});
