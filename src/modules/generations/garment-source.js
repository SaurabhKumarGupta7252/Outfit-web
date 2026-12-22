export function remoteGarmentPath(value) {
  const path = typeof value === 'string' ? value.trim() : '';
  return /^https:\/\//i.test(path) ? path : null;
}

export function hasGenerationGarment({ garmentImagePath, hasStoredGarment }) {
  return Boolean(remoteGarmentPath(garmentImagePath) || hasStoredGarment);
}
