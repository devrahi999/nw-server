'use strict';

/**
 * Lazy, never-throwing-at-import-time Firebase Admin bootstrap (CommonJS).
 *
 * Importing this module does NOT require `firebase-admin` and does NOT read or
 * validate credentials — so serverless cold starts and `/api/health` can load
 * it safely even when env vars are missing or the package is unavailable.
 * Everything happens inside [getAdmin], which is only called when a push is
 * actually being sent.
 *
 * Supported credential sources (first complete one wins):
 *   1. FIREBASE_SERVICE_ACCOUNT_JSON — full service-account JSON, either raw
 *      JSON text or base64-encoded JSON.
 *   2. FIREBASE_PROJECT_ID + FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY —
 *      literal "\n" sequences in the key are converted to real newlines.
 */

let adminModule = null;
let initialized = false;
let lastInitError = null;

/** Strips BOM / whitespace and optional surrounding quotes from an env value. */
function normalizeEnvText(raw) {
  if (raw === undefined || raw === null) return '';
  let text = String(raw).trim();
  if (!text) return '';
  // Some dashboards / secret stores wrap values in matching quotes.
  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'"))
  ) {
    if (text.length >= 2) {
      text = text.slice(1, -1).trim();
    }
  }
  // Strip a UTF-8 BOM if it survived copy/paste.
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1).trim();
  return text;
}

/** Normalises a private key (escaped \\n, surrounding quotes, stray CRs). */
function normalizePrivateKey(raw) {
  let key = normalizeEnvText(raw);
  if (!key) return '';
  key = key.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n').replace(/\r\n/g, '\n');
  return key.trim();
}

/**
 * Parses FIREBASE_SERVICE_ACCOUNT_JSON (raw JSON or base64-encoded JSON).
 * Returns a normalised `{ projectId, clientEmail, privateKey }` object, or
 * `null` when the value is empty / invalid. NEVER throws.
 */
function parseServiceAccountJson(raw) {
  const text = normalizeEnvText(raw);
  if (!text) return null;

  let jsonText = text;
  if (!jsonText.startsWith('{')) {
    try {
      const decoded = normalizeEnvText(Buffer.from(jsonText, 'base64').toString('utf8'));
      if (decoded.startsWith('{')) jsonText = decoded;
    } catch (_) {
      return null;
    }
  }

  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch (_) {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

  const projectId = String(parsed.project_id || parsed.projectId || '').trim();
  const clientEmail = String(parsed.client_email || parsed.clientEmail || '').trim();
  const privateKey = normalizePrivateKey(parsed.private_key || parsed.privateKey);
  if (!projectId || !clientEmail || !privateKey) return null;
  return { projectId, clientEmail, privateKey, source: 'service_account_json' };
}

/**
 * Reads credentials from [env] without touching `firebase-admin`.
 * Returns `{ projectId, clientEmail, privateKey, source }` or `null`.
 * NEVER throws.
 */
function readCredentials(env = process.env) {
  try {
    const source = env || {};
    const fromJson = parseServiceAccountJson(source.FIREBASE_SERVICE_ACCOUNT_JSON);
    if (fromJson) return fromJson;

    const projectId = normalizeEnvText(source.FIREBASE_PROJECT_ID);
    const clientEmail = normalizeEnvText(source.FIREBASE_CLIENT_EMAIL);
    const privateKey = normalizePrivateKey(source.FIREBASE_PRIVATE_KEY);
    if (projectId && clientEmail && privateKey) {
      return { projectId, clientEmail, privateKey, source: 'individual_env' };
    }
  } catch (_) {
    // Fall through to null.
  }
  return null;
}

/** Whether complete credentials appear to be configured. NEVER throws. */
function isConfigured(env = process.env) {
  return readCredentials(env) !== null;
}

/**
 * Safe, secret-free diagnostic used by `/api/health`. NEVER throws and never
 * includes credential material.
 */
function getConfigStatus(env = process.env) {
  const source = env || {};
  const rawJson = normalizeEnvText(source.FIREBASE_SERVICE_ACCOUNT_JSON);
  const hasIndividualVars = Boolean(
    normalizeEnvText(source.FIREBASE_PROJECT_ID) &&
      normalizeEnvText(source.FIREBASE_CLIENT_EMAIL) &&
      normalizePrivateKey(source.FIREBASE_PRIVATE_KEY)
  );

  let creds = null;
  let reason = null;
  try {
    creds = readCredentials(source);
  } catch (error) {
    creds = null;
    reason = error && error.message ? error.message : 'credential parse error';
  }

  if (!creds) {
    if (rawJson && !hasIndividualVars) {
      reason =
        'FIREBASE_SERVICE_ACCOUNT_JSON is set but could not be parsed as JSON or base64 JSON with project_id, client_email and private_key.';
    } else if (!rawJson && !hasIndividualVars) {
      reason =
        'No Firebase credentials found. Set FIREBASE_SERVICE_ACCOUNT_JSON or FIREBASE_PROJECT_ID + FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY.';
    } else if (!rawJson && hasIndividualVars) {
      reason = 'Individual FIREBASE_* variables are incomplete.';
    } else {
      reason = 'Firebase credentials could not be resolved.';
    }
  }

  return {
    firebaseConfigured: creds !== null,
    credentialSource: creds ? creds.source : 'none',
    hasServiceAccountJson: Boolean(rawJson),
    hasIndividualVars,
    hasNodeModule: adminModule !== null,
    reason,
    lastInitError: lastInitError ? String(lastInitError.message || lastInitError) : null,
  };
}

/** Lazily requires `firebase-admin`; throws a descriptive error only when called. */
function loadAdminModule() {
  if (adminModule) return adminModule;
  try {
    // eslint-disable-next-line global-require
    adminModule = require('firebase-admin');
  } catch (error) {
    const wrapped = new Error(
      `firebase-admin is not installed or could not be loaded: ${error && error.message ? error.message : error}`
    );
    wrapped.code = 'FIREBASE_ADMIN_UNAVAILABLE';
    throw wrapped;
  }
  return adminModule;
}

/**
 * Returns the initialized firebase-admin namespace (singleton).
 * Called lazily by `/api/notify` only. Throws a descriptive Error when
 * credentials are missing or firebase-admin cannot be loaded.
 */
function getAdmin() {
  try {
    if (initialized && adminModule) return adminModule;
    const admin = loadAdminModule();
    if (admin.apps && admin.apps.length > 0) {
      initialized = true;
      lastInitError = null;
      return admin;
    }
    const creds = readCredentials();
    if (!creds) {
      throw new Error(
        'Firebase Admin credentials are missing. Set FIREBASE_SERVICE_ACCOUNT_JSON ' +
          '(raw JSON or base64) OR FIREBASE_PROJECT_ID + FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY.'
      );
    }
    admin.initializeApp({
      credential: admin.credential.cert({
        projectId: creds.projectId,
        clientEmail: creds.clientEmail,
        privateKey: creds.privateKey,
      }),
    });
    initialized = true;
    lastInitError = null;
    return admin;
  } catch (error) {
    lastInitError = error;
    throw error;
  }
}

/** Test-only hook. */
function resetForTests() {
  initialized = false;
  lastInitError = null;
  adminModule = null;
}

module.exports = {
  getAdmin,
  isConfigured,
  getConfigStatus,
  readCredentials,
  parseServiceAccountJson,
  normalizePrivateKey,
  resetForTests,
};
