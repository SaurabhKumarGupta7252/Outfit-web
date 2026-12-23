import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import path from 'path';
import { fileURLToPath } from 'url';
import { sql } from 'drizzle-orm';
import { config } from './config/env.js';
import { db } from './db/index.js';
import { requestLogger } from './logger.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { appMeta, maintenance } from './middleware/app-meta.js';
import { globalLimiter } from './middleware/rate-limit.js';
import adminRouter from './modules/admin/admin.routes.js';
import authRouter from './modules/auth/auth.routes.js';
import { homeRouter } from './modules/banners/banners.routes.js';
import categoriesRouter from './modules/categories/categories.routes.js';
import devicesRouter from './modules/devices/devices.routes.js';
import generationsRouter from './modules/generations/generations.routes.js';
import imagesRouter from './modules/images/images.routes.js';
import profileRouter from './modules/profile/profile.routes.js';
import { myReportsRouter } from './modules/reports/reports.routes.js';
import storeRouter from './modules/store/store.routes.js';
import supportRouter from './modules/support/support.routes.js';
import templateImagesRouter from './modules/template-images/template-images.routes.js';
import templatesRouter from './modules/templates/templates.routes.js';
import usersRouter from './modules/users/users.routes.js';
import notificationsRouter from './modules/notifications/notifications.routes.js';
import walletRouter from './modules/wallet/wallet.routes.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function createApp() {
  const app = express();
  const startedAt = Date.now();

  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  app.use(helmet({
    contentSecurityPolicy: false, // allow admin panel inline scripts
  }));
  // Browsers are only allowed from the configured origins; the mobile app is not affected by CORS.
  app.use(cors({ origin: config.corsOrigins.length ? config.corsOrigins : '*' }));
  app.use(requestLogger);

  // Liveness: confirms the process is running. Independent of external services.
  // Includes maintenance flag so the mobile app can tell when maintenance ends.
  app.get('/health', async (_req, res) => {
    let maintenance = false;
    try {
      const { getSetting } = await import('./services/settings.js');
      maintenance = (await getSetting('maintenance')).enabled === true;
    } catch { /* DB may be down — report healthy, maintenance unknown */ }
    res.status(200).json({
      status: 'ok',
      message: 'Server is healthy',
      maintenance,
    });
  });

  // Readiness includes PostgreSQL so traffic is only routed when the database is reachable.
  app.get('/ready', async (req, res) => {
    try {
      await db.execute(sql`select 1`);
      res.status(200).json({ status: 'ready', database: 'connected' });
    } catch (error) {
      req.log.error({ err: error }, 'Database readiness check failed');
      res.status(503).json({ status: 'not_ready', database: 'unavailable' });
    }
  });

  // Shared web theme (stylesheet + brand mark) used by every page under public/.
  app.use('/assets', express.static(path.join(__dirname, '..', 'public', 'assets'), { maxAge: '1h' }));

  // Serve admin web panel static files
  app.use('/admin', express.static(path.join(__dirname, '..', 'public', 'admin')));

  // Public privacy policy page (used for the Google Play listing).
  app.use('/privacy', express.static(path.join(__dirname, '..', 'public', 'privacy')));
  app.get('/privacy-policy', (_req, res) => res.redirect(301, '/privacy/'));

  // Public terms and conditions (linked from the app and the Google Play listing).
  app.use('/terms', express.static(path.join(__dirname, '..', 'public', 'terms')));
  app.get(['/terms-and-conditions', '/terms-of-service'], (_req, res) => res.redirect(301, '/terms/'));

  // Public account deletion guide (used for the Google Play listing).
  app.use('/delete-account', express.static(path.join(__dirname, '..', 'public', 'delete-account')));

  // Increase JSON limit for bulk operations
  app.use(express.json({ limit: '100kb' }));

  const api = express.Router();
  api.use(globalLimiter);
  api.use(maintenance());
  api.use(appMeta());
  api.use('/auth', authRouter);
  api.use('/users', usersRouter);
  api.use('/devices', devicesRouter);
  api.use('/wallet', walletRouter);
  api.use('/notifications', notificationsRouter);
  api.use('/categories', categoriesRouter);
  api.use('/templates', templatesRouter);
  api.use('/template-images', templateImagesRouter);
  api.use('/home', homeRouter);
  api.use('/store', storeRouter);
  api.use('/support', supportRouter);
  api.use('/profile', profileRouter);
  api.use('/images', imagesRouter);
  api.use('/generations', generationsRouter);
  api.use('/reports', myReportsRouter);
  api.use('/admin', adminRouter);
  app.use('/api/v1', api);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
