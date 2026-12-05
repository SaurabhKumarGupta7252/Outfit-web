import { z } from 'zod';
import { query, withTransaction } from '../../db/index.js';
import { badRequest, conflict, notFound } from '../../utils/errors.js';
import { findOwnedGeneration } from '../generations/generations.service.js';

// ─── Vocabulary ──────────────────────────────────────────────────────────────

export const reportReasons = ['wrong_result', 'offensive', 'misleading', 'privacy', 'copyright', 'other'];
export const reasonLabels = {
  wrong_result: 'Wrong or broken result',
  offensive: 'Offensive or inappropriate',
  misleading: 'Misleading or deceptive',
  privacy: 'Privacy concern',
  copyright: 'Copyright violation',
  other: 'Other',
};

// open → in_review → resolved | dismissed. A closed report can be reopened.
export const activeStatuses = ['open', 'in_review'];
export const closedStatuses = ['resolved', 'dismissed'];

// ─── Validation ──────────────────────────────────────────────────────────────

const optionalText = (max) => z.string().trim().max(max).optional()
  .transform((value) => (value ? value : null));

export const createReportBody = z.object({
  reason: z.enum(reportReasons),
  details: optionalText(1000),
  appVersion: optionalText(32),
  platform: optionalText(32),
}).strict();

export const adminListQuery = z.object({
  status: z.enum(['open', 'in_review', 'closed', 'all', ...closedStatuses]).default('open'),
  reason: z.enum(reportReasons).optional(),
  page: z.coerce.number().int().min(1).max(10000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const adminUpdateBody = z.object({
  status: z.enum(activeStatuses),
  note: optionalText(2000),
}).strict();

export const adminCloseBody = z.object({
  outcome: z.enum(closedStatuses),
  hideImage: z.boolean().default(false),
  refund: z.boolean().default(false),
  note: optionalText(2000),
}).strict().refine((b) => b.outcome === 'resolved' || (!b.hideImage && !b.refund), {
  message: 'A dismissed report cannot hide the image or refund credits.',
});

// ─── Pure helpers (unit tested) ──────────────────────────────────────────────

/** Short reference shown to the user and the admin, e.g. "R-7F3K2A9C". */
export function reportReference(id) {
  return `R-${String(id).replace(/-/g, '').slice(0, 8).toUpperCase()}`;
}

/** The resolution stored when a report is closed. */
export function resolutionFor({ outcome, hideImage, refund }) {
  if (outcome === 'dismissed') return 'no_action';
  if (hideImage && refund) return 'hidden_and_refunded';
  if (hideImage) return 'image_hidden';
  if (refund) return 'credits_refunded';
  return 'no_action';
}

/** Report as the reporter sees it. The admin note stays internal. */
export function presentReport(row) {
  return {
    id: row.id,
    reference: reportReference(row.id),
    generationId: row.generation_id,
    reason: row.reason,
    reasonLabel: reasonLabels[row.reason] ?? row.reason,
    details: row.details,
    status: row.status,
    resolution: row.resolution,
    refundedCredits: row.refunded_credits,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    closedAt: row.closed_at,
  };
}

/** Full report for the admin panel, with the reporter and the look it is about. */
export function presentAdminReport(row) {
  const snapshot = row.snapshot || {};
  return {
    ...presentReport(row),
    adminNote: row.admin_note,
    snapshot,
    reporter: {
      kind: row.user_id ? 'user' : 'guest',
      userId: row.user_id,
      email: row.reporter_email ?? null,
      guestSessionId: row.user_id ? null : row.guest_session_id,
    },
    reviewedBy: row.reviewer_email ?? null,
    generation: row.generation_id && row.g_status ? {
      id: row.generation_id,
      status: row.g_status,
      templateName: row.g_template_name ?? snapshot.templateName ?? null,
      creditsCharged: row.g_credits,
      adminHidden: row.g_admin_hidden,
      outputUrl: row.g_output_image_id ? `/api/v1/admin/images/${row.g_output_image_id}/content` : null,
      originalUrl: row.g_uploaded_image_id ? `/api/v1/admin/images/${row.g_uploaded_image_id}/content` : null,
      createdAt: row.g_created_at,
    } : null,
    otherActiveReports: row.other_active ?? 0,
  };
}

function reporterColumns(auth) {
  return auth.kind === 'user'
    ? { userId: auth.userId, guestSessionId: null }
    : { userId: null, guestSessionId: auth.guestSessionId };
}

function reporterClause(auth, index) {
  return auth.kind === 'user'
    ? { sql: `user_id = $${index}`, value: auth.userId }
    : { sql: `guest_session_id = $${index} AND user_id IS NULL`, value: auth.guestSessionId };
}

// ─── Reporter side ───────────────────────────────────────────────────────────

/**
 * Files a report on one of the caller's own looks. Reporting the same look again while
 * the earlier report is still open updates that report instead of adding a duplicate.
 */
export async function createReport(auth, generationId, body) {
  const generation = await findOwnedGeneration(auth, generationId);
  const who = reporterColumns(auth);
  const owner = reporterClause(auth, 2);

  const { rows: [existing] } = await query(
    `SELECT * FROM generation_reports
      WHERE generation_id = $1 AND ${owner.sql} AND status IN ('open', 'in_review')`,
    [generationId, owner.value],
  );
  if (existing) {
    const { rows: [row] } = await query(
      `UPDATE generation_reports SET reason = $2, details = COALESCE($3, details), updated_at = now()
        WHERE id = $1 RETURNING *`,
      [existing.id, body.reason, body.details],
    );
    return { report: presentReport(row), created: false };
  }

  const snapshot = {
    templateId: generation.template_id,
    templateName: generation.template_name,
    generationStatus: generation.status,
    garmentType: generation.garment_type ?? null,
    creditsCharged: generation.application_credits,
    outputImageId: generation.output_image_id,
    uploadedImageId: generation.uploaded_image_id,
    generationCreatedAt: generation.created_at,
    appVersion: body.appVersion,
    platform: body.platform,
  };

  try {
    const { rows: [row] } = await query(
      `INSERT INTO generation_reports (generation_id, user_id, guest_session_id, reason, details, snapshot)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [generationId, who.userId, who.guestSessionId, body.reason, body.details, JSON.stringify(snapshot)],
    );
    return { report: presentReport(row), created: true };
  } catch (error) {
    // A double tap raced the first insert: return the report that won.
    if (error.code !== '23505') throw error;
    return createReport(auth, generationId, body);
  }
}

/** The caller's latest report on one of their looks, or null. */
export async function getMyReportForGeneration(auth, generationId) {
  await findOwnedGeneration(auth, generationId);
  const owner = reporterClause(auth, 2);
  const { rows: [row] } = await query(
    `SELECT * FROM generation_reports WHERE generation_id = $1 AND ${owner.sql}
      ORDER BY created_at DESC LIMIT 1`,
    [generationId, owner.value],
  );
  return row ? presentReport(row) : null;
}

export async function listMyReports(auth, limit, offset) {
  const owner = reporterClause(auth, 1);
  const [list, count] = await Promise.all([
    query(`SELECT * FROM generation_reports WHERE ${owner.sql} ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
      [owner.value, limit, offset]),
    query(`SELECT count(*)::int AS total FROM generation_reports WHERE ${owner.sql}`, [owner.value]),
  ]);
  return { reports: list.rows.map(presentReport), total: count.rows[0].total };
}

// ─── Admin side ──────────────────────────────────────────────────────────────

const adminSelect = `
  SELECT r.*, u.email AS reporter_email, rv.email AS reviewer_email,
         g.status AS g_status, g.application_credits AS g_credits, g.admin_hidden AS g_admin_hidden,
         g.output_image_id AS g_output_image_id, g.uploaded_image_id AS g_uploaded_image_id,
         g.created_at AS g_created_at, t.name AS g_template_name,
         (SELECT count(*)::int FROM generation_reports o
           WHERE o.generation_id = r.generation_id AND o.id <> r.id AND o.status IN ('open', 'in_review')) AS other_active
    FROM generation_reports r
    LEFT JOIN users u ON u.id = r.user_id
    LEFT JOIN users rv ON rv.id = r.reviewed_by
    LEFT JOIN generations g ON g.id = r.generation_id
    LEFT JOIN templates t ON t.id = g.template_id`;

function statusFilter(status) {
  if (status === 'all') return { sql: 'TRUE', values: [] };
  if (status === 'closed') return { sql: `r.status IN ('resolved', 'dismissed')`, values: [] };
  return { sql: 'r.status = $1', values: [status] };
}

export async function adminListReports({ status, reason, page, limit }) {
  const filter = statusFilter(status);
  const params = [...filter.values];
  let where = filter.sql;
  if (reason) { params.push(reason); where += ` AND r.reason = $${params.length}`; }

  const [list, count, counts] = await Promise.all([
    query(`${adminSelect} WHERE ${where} ORDER BY r.created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, (page - 1) * limit]),
    query(`SELECT count(*)::int AS total FROM generation_reports r WHERE ${where}`, params),
    query(`SELECT status, count(*)::int AS n FROM generation_reports GROUP BY status`),
  ]);
  const byStatus = { open: 0, in_review: 0, resolved: 0, dismissed: 0 };
  for (const row of counts.rows) byStatus[row.status] = row.n;
  return { reports: list.rows.map(presentAdminReport), total: count.rows[0].total, counts: byStatus };
}

export async function adminGetReport(id) {
  const { rows: [row] } = await query(`${adminSelect} WHERE r.id = $1`, [id]);
  if (!row) throw notFound('Report not found.');
  return presentAdminReport(row);
}

/** Moves a report between open and in review (claim it, or put it back), or reopens a closed one. */
export async function adminUpdateReport(id, adminId, { status, note }) {
  const { rows: [row] } = await query(
    `UPDATE generation_reports
        SET status = $2, admin_note = COALESCE($3, admin_note), reviewed_by = $4,
            closed_at = NULL, resolution = NULL, updated_at = now()
      WHERE id = $1 RETURNING id`,
    [id, status, note, adminId],
  );
  if (!row) throw notFound('Report not found.');
  return adminGetReport(id);
}

/**
 * Closes a report. "resolved" can hide the image from the reporter and/or refund the
 * credits the look cost (once per look, as free credits). Other open reports on the same
 * look are closed with it.
 */
export async function adminCloseReport(id, adminId, { outcome, hideImage, refund, note }) {
  const resolution = resolutionFor({ outcome, hideImage, refund });

  const closedIds = await withTransaction(async (client) => {
    const { rows: [report] } = await client.query('SELECT * FROM generation_reports WHERE id = $1 FOR UPDATE', [id]);
    if (!report) throw notFound('Report not found.');
    if (closedStatuses.includes(report.status)) throw conflict('This report is already closed. Reopen it first.', 'REPORT_CLOSED');
    if ((hideImage || refund) && !report.generation_id) {
      throw conflict('The look no longer exists, so it cannot be hidden or refunded.', 'GENERATION_GONE');
    }

    let refunded = 0;
    if (report.generation_id && (hideImage || refund)) {
      const { rows: [g] } = await client.query('SELECT * FROM generations WHERE id = $1 FOR UPDATE', [report.generation_id]);
      if (!g) throw conflict('The look no longer exists.', 'GENERATION_GONE');

      if (hideImage) {
        await client.query(
          `UPDATE generations SET admin_hidden = true, admin_hidden_at = now(), admin_hidden_reason = $2, updated_at = now()
            WHERE id = $1`,
          [g.id, `Reported: ${reasonLabels[report.reason]}`],
        );
      }

      if (refund) {
        if (g.status === 'REFUNDED') throw conflict('This look was already refunded automatically.', 'ALREADY_REFUNDED');
        const amount = g.application_credits;
        if (!(amount > 0)) throw badRequest('This look did not cost any credits.');
        const { rows: [w] } = await client.query(
          'SELECT free_balance, purchased_balance FROM wallets WHERE id = $1 FOR UPDATE', [g.wallet_id]);
        const before = w.free_balance + w.purchased_balance;
        try {
          // The idempotency key makes this refund happen at most once per look.
          await client.query(
            `INSERT INTO credit_transactions
               (wallet_id, transaction_type, credit_source, amount, free_delta, purchased_delta,
                balance_before, balance_after, reference_id, idempotency_key, description)
             VALUES ($1, 'CREDIT', 'GENERATION_REFUND', $2, $2, 0, $3, $4, $5, $6, $7)`,
            [g.wallet_id, amount, before, before + amount, g.id, `report-refund:${g.id}`,
              `Refund for reported look (${reportReference(report.id)})`],
          );
        } catch (error) {
          if (error.code === '23505') throw conflict('Credits for this look were already refunded.', 'ALREADY_REFUNDED');
          throw error;
        }
        await client.query('UPDATE wallets SET free_balance = free_balance + $2, updated_at = now() WHERE id = $1', [g.wallet_id, amount]);
        refunded = amount;
      }
    }

    await client.query(
      `UPDATE generation_reports
          SET status = $2, resolution = $3, refunded_credits = refunded_credits + $4,
              admin_note = COALESCE($5, admin_note), reviewed_by = $6, closed_at = now(), updated_at = now()
        WHERE id = $1`,
      [id, outcome, resolution, refunded, note, adminId],
    );

    // Duplicates: other active reports on the same look close with the same outcome.
    const { rows: siblings } = report.generation_id
      ? await client.query(
        `UPDATE generation_reports
            SET status = $2, resolution = $3, reviewed_by = $4, closed_at = now(), updated_at = now(),
                admin_note = COALESCE(admin_note || E'\\n', '') || $5
          WHERE generation_id = $1 AND id <> $6 AND status IN ('open', 'in_review') RETURNING id`,
        [report.generation_id, outcome, resolution, adminId, `Closed together with ${reportReference(id)}.`, id],
      )
      : { rows: [] };
    return siblings.map((s) => s.id);
  });

  return { report: await adminGetReport(id), alsoClosed: closedIds.length };
}
