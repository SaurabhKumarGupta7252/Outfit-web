import test from 'node:test';
import assert from 'node:assert/strict';
import { publicSupportSettings, supportDefaults, supportSettingsSchema } from '../src/services/support-settings.js';

test('WhatsApp support is off by default and disabled numbers are not public', () => {
  assert.deepEqual(publicSupportSettings(supportDefaults), { whatsappEnabled: false, whatsappNumber: '' });
  assert.deepEqual(publicSupportSettings({ whatsappEnabled: false, whatsappNumber: '12025550123' }), supportDefaults);
  assert.deepEqual(publicSupportSettings({}), supportDefaults);
});

test('international formatting is normalized before storing and publishing', () => {
  const value = supportSettingsSchema.parse({ whatsappEnabled: true, whatsappNumber: '+1 (202) 555-0123' });
  assert.deepEqual(value, { whatsappEnabled: true, whatsappNumber: '12025550123' });
  assert.deepEqual(publicSupportSettings(value), value);
});

test('enabling requires a number and rejects URLs, invalid digits and extra fields', () => {
  for (const whatsappNumber of ['', '123', '0123456789', '1234567890123456', 'https://wa.me/12025550123', '12025550123?text=hello', '12025550123@example.test']) {
    const value = { whatsappEnabled: true, whatsappNumber };
    assert.equal(supportSettingsSchema.safeParse(value).success, false, whatsappNumber);
    assert.deepEqual(publicSupportSettings(value), supportDefaults);
  }
  assert.equal(supportSettingsSchema.safeParse({ whatsappEnabled: 'true', whatsappNumber: '12025550123' }).success, false);
  assert.equal(supportSettingsSchema.safeParse({ whatsappEnabled: true, whatsappNumber: '12025550123', apiKey: 'private' }).success, false);
});

test('a disabled contact can be cleared or kept for later', () => {
  assert.deepEqual(supportSettingsSchema.parse(supportDefaults), supportDefaults);
  assert.equal(supportSettingsSchema.parse({ whatsappEnabled: false, whatsappNumber: '+1 202 555 0123' }).whatsappNumber, '12025550123');
});
