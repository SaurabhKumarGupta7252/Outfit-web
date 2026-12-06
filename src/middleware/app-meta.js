import { getSetting } from '../services/settings.js';

export function appMeta() {
  return async (_req, res, next) => {
    try {
      const ver = await getSetting('app_version');
      res.locals.appMeta = {
        minVersion: ver.minVersion,
        latestVersion: ver.latestVersion,
      };
    } catch {
      // settings unavailable — skip meta silently
    }
    next();
  };
}

export function maintenance() {
  return async (req, res, next) => {
    if (req.path.startsWith('/admin')) return next();
    try {
      const m = await getSetting('maintenance');
      if (m.enabled) {
        return res.status(503).json({
          success: false,
          error: { code: 'MAINTENANCE', message: m.message || 'We are upgrading. Back shortly.' },
        });
      }
    } catch {
      // settings unavailable — allow through
    }
    next();
  };
}
