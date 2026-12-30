import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

// Requires an empty, migrated, disposable database. All push requests use a fake sender.
test('notification audience, duplicate sends and delivery totals', {
  skip: !process.env.NOTIFICATION_TEST_DATABASE_URL,
}, async (t) => {
  process.env.NODE_ENV = 'test';
  process.env.TEST_DATABASE_URL = process.env.NOTIFICATION_TEST_DATABASE_URL;
  const { query, pool } = await import('../src/db/index.js');
  t.after(() => pool.end());
  const { createNotification, sendNotification, deliverySummaries, presentNotification } =
    await import('../src/modules/notifications/notifications.service.js');
  const one = async (sql, params) => (await query(sql, params)).rows[0];
  assert.equal((await one('SELECT count(*)::int AS count FROM users')).count, 0,
    'Notification tests require a fresh database');
  const device = async (hash, token) => (await one(
    `INSERT INTO device_installations(installation_uuid, secret_hash, ssaid_hash, fcm_token, fcm_token_set_at)
     VALUES ($1,'test',$2,$3,now()) RETURNING id`, [randomUUID(), hash, token])).id;
  const guest = async (installation, status = 'active') => {
    const { id } = await one(
      `INSERT INTO guest_sessions(installation_id,guest_token_hash,status,linked_at)
       VALUES ($1,'test',$2::varchar,CASE WHEN $2::varchar = 'linked' THEN now() END) RETURNING id`, [installation, status]);
    return (await one("INSERT INTO users(kind,guest_session_id) VALUES ('guest',$1) RETURNING id", [id])).id;
  };
  const { id: admin } = await one("INSERT INTO users(email,role) VALUES ('admin@example.test','admin') RETURNING id");
  const old = await device('phone', 'old');
  const current = await device('phone', 'current');
  await query("UPDATE device_installations SET fcm_token_set_at=now()-interval '1 hour' WHERE id=$1", [old]);
  await guest(old);
  await guest(current);
  await guest(await device(null, 'current'));
  await guest(await device(null, 'invalid'));
  await guest(await device(null, null));
  const linked = await guest(await device(null, 'linked'), 'linked');
  for (const installation of [current, current, await device(null, 'second')]) {
    await query(`INSERT INTO refresh_tokens(user_id,token_hash,installation_id,expires_at)
      VALUES ($1,$2,$3,now()+interval '1 day')`, [admin, randomUUID(), installation]);
  }
  const calls = [];
  const send = async (tokens) => {
    calls.push(tokens.sort());
    return { results: tokens.map((token) => token === 'invalid'
      ? { token, success: false, error: 'messaging/registration-token-not-registered' }
      : { token, success: true, messageId: randomUUID() }) };
  };
  const input = { title: 'Test', body: 'Test', targetType: 'broadcast' };
  const { id } = await createNotification(input);
  await Promise.all([sendNotification(id, admin, send), sendNotification(id, admin, send)]);
  for (let i = 0; i < 100; i++) {
    if ((await one('SELECT fcm_total FROM notifications WHERE id=$1', [id])).fcm_total) break;
    await delay(20);
  }
  const repeated = await sendNotification(id, admin, send);
  assert.deepEqual(calls, [['current', 'invalid', 'second']]);
  assert.deepEqual(presentNotification(repeated).delivery,
    { total: 4, sent: 2, failed: 1, noToken: 1, pending: 0 });
  const inbox = await query('SELECT user_id FROM user_notifications WHERE notification_id=$1', [id]);
  assert.equal(inbox.rowCount, 6);
  assert.ok(!inbox.rows.some((r) => r.user_id === linked));
  const targeted = await createNotification({ ...input, targetType: 'user', targetUserId: linked });
  await assert.rejects(sendNotification(targeted.id, admin, send), { statusCode: 409 });

  // Previous broadcasts counted linked guests and missing tokens under failed.
  const legacy = await createNotification(input);
  const row = await one(`UPDATE notifications SET status='sent',sent_at=now(),
    fcm_total=3,fcm_failed=3 WHERE id=$1 RETURNING *`, [legacy.id]);
  await query(`INSERT INTO user_notifications(notification_id,user_id,fcm_status)
    VALUES ($1,$2,'no_token'),($1,$3,'no_token'),($1,$4,'failed')`,
    [legacy.id, linked, admin, inbox.rows.find((r) => r.user_id !== admin).user_id]);
  const [oldSummary] = await deliverySummaries([row]);
  assert.deepEqual(presentNotification(oldSummary).delivery,
    { total: 2, sent: 0, failed: 1, noToken: 1, pending: 0 });
});
