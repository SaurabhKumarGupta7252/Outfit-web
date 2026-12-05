// What the user asks Magic Hour to replace. Magic Hour's ai-clothes-changer takes
// garment_type = entire_outfit | upper_body | lower_body (dresses is deprecated) and has no
// automatic mode, so "auto" means: use the garment type stored on the template.
export const generationGarmentTypes = ['auto', 'entire_outfit', 'upper_body', 'lower_body'];
const providerGarmentTypes = new Set(['entire_outfit', 'upper_body', 'lower_body']);

/** The value stored on the generation: null for auto. */
export function storedGarmentType(requested) {
  return requested && requested !== 'auto' ? requested : null;
}

/** The garment_type sent to Magic Hour for a generation. */
export function providerGarmentType(chosen, templateType) {
  if (providerGarmentTypes.has(chosen)) return chosen;
  if (providerGarmentTypes.has(templateType)) return templateType;
  return 'entire_outfit';
}
