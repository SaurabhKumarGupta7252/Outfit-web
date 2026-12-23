import { Router } from 'express';
import { getSetting } from '../../services/settings.js';
import { publicSupportSettings } from '../../services/support-settings.js';
import { ok } from '../../utils/respond.js';

const supportRouter = Router();

// Available to guests too. Exposes only the enabled support contact, never admin settings.
supportRouter.get('/config', async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  ok(res, { support: publicSupportSettings(await getSetting('support')) });
});

export default supportRouter;
