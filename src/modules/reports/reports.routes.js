import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../../middleware/require-auth.js';
import { validate } from '../../middleware/validate.js';
import { offsetOf, pageMeta, paginationQuery } from '../../utils/pagination.js';
import { ok } from '../../utils/respond.js';
import * as reports from './reports.service.js';

const idParams = z.object({ id: z.string().uuid() });

// ─── Reporter: GET /reports (my reports) ─────────────────────────────────────
export const myReportsRouter = Router();
myReportsRouter.use(requireAuth);

myReportsRouter.get('/', validate({ query: z.object(paginationQuery) }), async (req, res) => {
  const page = req.valid.query;
  const result = await reports.listMyReports(req.auth, page.limit, offsetOf(page));
  ok(res, { reports: result.reports }, { meta: pageMeta(page, result.total) });
});

// Mounted on the generations router (already behind requireAuth).
export function mountGenerationReportRoutes(router) {
  router.post('/:id/reports', validate({ params: idParams, body: reports.createReportBody }), async (req, res) => {
    const result = await reports.createReport(req.auth, req.valid.params.id, req.valid.body);
    ok(res, { report: result.report, created: result.created }, { status: result.created ? 201 : 200 });
  });

  router.get('/:id/report', validate({ params: idParams }), async (req, res) => {
    ok(res, { report: await reports.getMyReportForGeneration(req.auth, req.valid.params.id) });
  });
}

// ─── Admin: /admin/reports (mounted after requireAdmin) ──────────────────────
export const adminReportsRouter = Router();

adminReportsRouter.get('/', validate({ query: reports.adminListQuery }), async (req, res) => {
  const q = req.valid.query;
  const result = await reports.adminListReports(q);
  ok(res, { reports: result.reports, counts: result.counts }, { meta: pageMeta(q, result.total) });
});

adminReportsRouter.get('/:id', validate({ params: idParams }), async (req, res) => {
  ok(res, { report: await reports.adminGetReport(req.valid.params.id) });
});

adminReportsRouter.patch('/:id', validate({ params: idParams, body: reports.adminUpdateBody }), async (req, res) => {
  ok(res, { report: await reports.adminUpdateReport(req.valid.params.id, req.auth.userId, req.valid.body) });
});

adminReportsRouter.post('/:id/close', validate({ params: idParams, body: reports.adminCloseBody }), async (req, res) => {
  const result = await reports.adminCloseReport(req.valid.params.id, req.auth.userId, req.valid.body);
  ok(res, result);
});
