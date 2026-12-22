import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { hasGenerationGarment, remoteGarmentPath } from '../src/modules/generations/garment-source.js';

describe('generation garment source', () => {
  it('accepts and trims HTTPS garment paths', () => {
    assert.equal(remoteGarmentPath(' https://images.example/garment.jpg '), 'https://images.example/garment.jpg');
    assert.equal(remoteGarmentPath('http://images.example/garment.jpg'), null);
    assert.equal(remoteGarmentPath(''), null);
    assert.equal(remoteGarmentPath(null), null);
  });

  it('accepts a stored private garment image when no remote path exists', () => {
    assert.equal(hasGenerationGarment({ garmentImagePath: null, hasStoredGarment: true }), true);
    assert.equal(hasGenerationGarment({ garmentImagePath: null, hasStoredGarment: false }), false);
    assert.equal(hasGenerationGarment({ garmentImagePath: 'https://images.example/look.jpg' }), true);
  });
});
