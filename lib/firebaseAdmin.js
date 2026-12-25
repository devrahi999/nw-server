'use strict';

/**
 * Singleton Firebase Admin initializer.
 *
 * Credentials are read from environment variables in one of two shapes:
 *
 *   1. FIREBASE_SERVICE_ACCOUNT_JSON — the full service-account JSON either
 *      as a raw JSON string or base64-encoded JSON (handy on Vercel / Docker
 *      where multi-line values are awkward).
 *   2. FIREBASE_PROJECT_ID + FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY —
 *      separate values; literal "\n" sequences in the private key are
 *      converted back to real newlines automatically.
 *
 * The same credentials are used by the Vercel serverless functions and by the
 * standalone `server.js` host entrypoint.
 */

const admin = require('firebase-admin');

let initialized = false;

/**
 * Parses FIREBASE_SERVICE_ACCOUNT_JSON (raw JSON or base64 of JSON).
 * Returns a service-account object or `null` when the value is empty.
 */
function parseServiceAccountJson(raw) {
  if (raw === undefined || raw === null) return null;
  let text = String(raw).trim();
  if (!text) return null;

  // Strip optional surrounding quotes that some dashboards add.
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    text = text.slice(1, -1).trim();
  }

  if (!text.startsWith('{')) {
    // Try base64-encoded JSON.
    try {
      const decoded = Buffer.from(text, 'base64').toString('utf8').trim();
      if (decoded.startsWith('{')) text = decoded;
    } catch (_) {
      // Fall through to the JSON.parse error below.
    }
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON or base64 JSON: ${error.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON must decode to a JSON object.');
  }
  if (typeof parsed.private_key === 'string') {
    parsed.private_key = parsed.private_key.replace(/\\n/g, '\n');
  }
  return parsed;
}

/**
 * Builds a firebase-admin credential from the environment, or returns `null`
 * when no complete credential is configured.
 */
function credentialFromEnv(env = process.env) {
  const fromJson = parseServiceAccountJson(env.FIREBASE_SERVICE_ACCOUNT_JSON);
  if (fromJson && fromJson.project_id && fromJson.client_email && fromJson.private_key) {
    return admin.credential.cert(fromJson);
  }

  const projectId = String(env.FIREBASE_PROJECT_ID || '').trim();
  const clientEmail = String(env.FIREBASE_CLIENT_EMAIL || '').trim();
  let privateKey = String(env.FIREBASE_PRIVATE_KEY || '').trim();
  if (projectId && clientEmail && privateKey) {
    privateKey = privateKey.replace(/\\n/g, '\n');
    return admin.credential.cert({ projectId, clientEmail, privateKey });
  }
  return null;
}

/**
 * Returns the initialized firebase-admin namespace (singleton).
 * Throws a descriptive error when credentials are missing.
 */
function getAdmin() {
  if (initialized) return admin;
  if (admin.apps && admin.apps.length > 0) {
    initialized = true;
    return admin;
  }
  const credential = credentialFromEnv();
  if (!credential) {
    throw new Error(
      'Firebase Admin credentials are missing. Set FIREBASE_SERVICE_ACCOUNT_JSON ' +
        '(full JSON or base64) OR FIREBASE_PROJECT_ID + FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY.'
    );
  }
  admin.initializeApp({ credential });
  initialized = true;
  return admin;
}

/** Whether credentials appear to be configured (without initializing). */
function isConfigured(env = process.env) {
  try {
    return credentialFromEnv(env) !== null;
  } catch (_) {
    return false;
  }
}

/** Test-only hook. */
function resetForTests() {
  initialized = false;
}

module.exports = {
  getAdmin,
  isConfigured,
  credentialFromEnv,
  parseServiceAccountJson,
  resetForTests,
};
