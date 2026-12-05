import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  adminCloseBody, adminListQuery, createReportBody, presentAdminReport, presentReport, reportReasons, reportReference, resolutionFor,
} from '../src/modules/reports/reports.service.js';

const row = {
  id: '7f3k2a9c-0000-4000-8000-000000000001', generation_id: 'g1', user_id: 5, guest_session_id: null,
  reason: 'wrong_result', details: 'Arms melted', status: 'open', resolution: null, refunded_credits: 0,
  admin_note: 'internal', snapshot: { platform: 'android', templateName: 'IMG_1' },
  created_at: 'c', updated_at: 'u', closed_at: null,
};

describe('report helpers', () => {
  it('builds a short upper-case reference', () => {
    assert.equal(reportReference('7f3k2a9c-0000-4000-8000-000000000001'), 'R-7F3K2A9C');
  });

  it('maps a close request to a resolution', () => {
    assert.equal(resolutionFor({ outcome: 'dismissed' }), 'no_action');
    assert.equal(resolutionFor({ outcome: 'resolved', hideImage: true, refund: true }), 'hidden_and_refunded');
    assert.equal(resolutionFor({ outcome: 'resolved', hideImage: true }), 'image_hidden');
    assert.equal(resolutionFor({ outcome: 'resolved', refund: true }), 'credits_refunded');
    assert.equal(resolutionFor({ outcome: 'resolved' }), 'no_action');
  });

  it('keeps the admin note out of the reporter view', () => {
    const r = presentReport(row);
    assert.equal('adminNote' in r, false);
    assert.equal(r.reasonLabel, 'Wrong or broken result');
    assert.equal(presentAdminReport(row).adminNote, 'internal');
  });

  it('labels guest reporters and a deleted look', () => {
    const a = presentAdminReport({ ...row, user_id: null, guest_session_id: 'gs', g_status: undefined });
    assert.equal(a.reporter.kind, 'guest');
    assert.equal(a.reporter.guestSessionId, 'gs');
    assert.equal(a.generation, null);
  });
});

describe('report validation', () => {
  it('accepts the six reasons and optional details', () => {
    assert.deepEqual(reportReasons, ['wrong_result', 'offensive', 'misleading', 'privacy', 'copyright', 'other']);
    assert.deepEqual(createReportBody.parse({ reason: 'privacy', details: '  ' }),
      { reason: 'privacy', details: null, appVersion: null, platform: null });
  });

  it('rejects unknown reasons, long details and extra fields', () => {
    assert.equal(createReportBody.safeParse({ reason: 'spam' }).success, false);
    assert.equal(createReportBody.safeParse({ reason: 'other', details: 'x'.repeat(1001) }).success, false);
    assert.equal(createReportBody.safeParse({ reason: 'other', userId: 1 }).success, false);
  });

  it('a dismissed report cannot hide the image or refund', () => {
    assert.equal(adminCloseBody.safeParse({ outcome: 'dismissed', refund: true }).success, false);
    assert.equal(adminCloseBody.safeParse({ outcome: 'dismissed', hideImage: true }).success, false);
    assert.equal(adminCloseBody.safeParse({ outcome: 'dismissed' }).success, true);
    assert.deepEqual(adminCloseBody.parse({ outcome: 'resolved', refund: true }),
      { outcome: 'resolved', hideImage: false, refund: true, note: null });
  });

  it('lists open reports by default', () => {
    assert.deepEqual(adminListQuery.parse({}), { status: 'open', page: 1, limit: 20 });
    assert.equal(adminListQuery.safeParse({ status: 'closed' }).success, true);
  });
});
