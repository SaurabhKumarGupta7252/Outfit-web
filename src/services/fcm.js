/**
 * Firebase Cloud Messaging via firebase-admin SDK.
 * Requires FIREBASE_SERVICE_ACCOUNT_JSON (the full service-account JSON as a string)
 * OR GOOGLE_APPLICATION_CREDENTIALS pointing to the file.
 */
import { getApps, initializeApp, cert } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
import { config } from '../config/env.js';

function getApp() {
  if (getApps().length) return getApps()[0];
  if (!config.firebase.configured) return null;
  const serviceAccount = JSON.parse(config.firebase.serviceAccountJson);
  return initializeApp({ credential: cert(serviceAccount) });
}

/**
 * Send a notification to multiple FCM tokens.
 * Returns { successCount, failureCount, results: [{ token, success, messageId?, error? }] }
 */
export async function sendToTokens(tokens, { title, body, imageUrl, deepLink }) {
  const app = getApp();
  if (!app || !tokens.length) {
    return { successCount: 0, failureCount: tokens.length, results: tokens.map((token) => ({ token, success: false, error: 'FCM not configured' })) };
  }

  const messaging = getMessaging(app);

  // FCM sendEachForMulticast accepts up to 500 tokens per call.
  const CHUNK = 500;
  const allResults = [];

  for (let i = 0; i < tokens.length; i += CHUNK) {
    const chunk = tokens.slice(i, i + CHUNK);
    // Data-only on Android so the app draws every notification itself (image, colour app icon,
    // sound) whether it is open, in the background or closed. iOS still needs an alert payload.
    const message = {
      data: {
        title,
        body,
        ...(imageUrl ? { imageUrl } : {}),
        ...(deepLink ? { deepLink } : {}),
      },
      tokens: chunk,
      android: { priority: 'high' },
      apns: {
        headers: { 'apns-priority': '10' },
        payload: { aps: { alert: { title, body }, sound: 'default', 'mutable-content': 1 } },
        ...(imageUrl ? { fcmOptions: { imageUrl } } : {}),
      },
    };

    let batchRes;
    try {
      batchRes = await messaging.sendEachForMulticast(message);
    } catch (error) {
      // Keep earlier results and never resubmit an uncertain batch.
      for (const token of chunk) {
        allResults.push({ token, success: false, error: error.code || 'messaging/send-failed' });
      }
      continue;
    }
    batchRes.responses.forEach((res, j) => {
      allResults.push({
        token: chunk[j],
        success: res.success,
        messageId: res.messageId ?? null,
        error: res.error?.code ?? null,
      });
    });
  }

  return {
    successCount: allResults.filter((r) => r.success).length,
    failureCount: allResults.filter((r) => !r.success).length,
    results: allResults,
  };
}

/** True when FCM is usable this run. */
export const isFcmConfigured = () => Boolean(config.firebase.configured);
