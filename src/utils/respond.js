// Every response uses one envelope:
//   success: { success: true, data, meta? }
//   failure: { success: false, error: { code, message, details? } }
export function ok(res, data = null, { status = 200, meta } = {}) {
  const body = { success: true, data };
  const merged = { ...res.locals?.appMeta, ...meta };
  if (Object.keys(merged).length) body.meta = merged;
  return res.status(status).json(body);
}

export function fail(res, status, code, message, details) {
  const error = { code, message };
  if (details) error.details = details;
  return res.status(status).json({ success: false, error });
}
