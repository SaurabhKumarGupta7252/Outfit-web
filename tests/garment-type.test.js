import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { generationGarmentTypes, providerGarmentType, storedGarmentType } from '../src/modules/generations/garment-type.js';

describe('fit zone → Magic Hour garment_type', () => {
  it('accepts the four app choices', () => {
    assert.deepEqual(generationGarmentTypes, ['auto', 'entire_outfit', 'upper_body', 'lower_body']);
  });

  it('stores auto as null and the others as given', () => {
    assert.equal(storedGarmentType('auto'), null);
    assert.equal(storedGarmentType(undefined), null);
    assert.equal(storedGarmentType('upper_body'), 'upper_body');
  });

  it('sends the chosen zone, or the template type for auto', () => {
    assert.equal(providerGarmentType('lower_body', 'entire_outfit'), 'lower_body');
    assert.equal(providerGarmentType('entire_outfit', 'upper_body'), 'entire_outfit');
    assert.equal(providerGarmentType(null, 'upper_body'), 'upper_body');
    assert.equal(providerGarmentType(undefined, 'lower_body'), 'lower_body');
  });

  it('never sends a value Magic Hour does not accept', () => {
    assert.equal(providerGarmentType(null, null), 'entire_outfit');
    assert.equal(providerGarmentType('dresses', 'weird'), 'entire_outfit');
  });
});
