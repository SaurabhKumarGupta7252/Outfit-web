import { config } from './src/config/env.js';
import { createApp } from './src/app.js';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { db, pool } from './src/db/index.js';
import { logger } from './src/logger.js';
import { startGenerationWorker } from './src/modules/generations/generations.worker.js';
import { startVoidedSync } from './src/modules/purchases/purchases.service.js';

// Applied before listening: if a migration fails the new deploy never comes up and the
// previous one keeps serving.
if (config.runMigrationsOnStart) {
  await migrate(db, { migrationsFolder: './drizzle' });
  logger.info('Database migrations applied');
}

const app = createApp();

const server = app.listen(config.port, () => {
  logger.info(`Outfit API listening on http://localhost:${config.port}`);
});
const stopWorker = startGenerationWorker();
// Reverses Google Play refunds/chargebacks every 6 hours (only when Play is configured).
const voidedSync = startVoidedSync();
if (!config.magicHour.configured) logger.warn('MAGIC_HOUR_API_KEY is not set; outfit generation is disabled.');

function shutdown() {
  stopWorker();
  if (voidedSync) clearInterval(voidedSync);
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
