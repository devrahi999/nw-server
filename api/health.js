'use strict';

/**
 * Vercel Serverless Function: GET /api/health (also GET /health via rewrite).
 *
 * Pure CommonJS, self-contained standard `(req, res)` handler. It does NOT
 * require `firebase-admin` and does NOT initialize Firebase, so it can never
 * crash with INTERNAL_FUNCTION_INVOCATION_FAILED — it always answers HTTP 200
 * JSON telling you whether the deployment is live and whether Firebase env
 * vars are detected.
 *
 * Example response:
 *   {
 *     "ok": true,
 *     "service": "nearwave-push-server",
 *     "status": "ok",
 *     "firebaseConfigured": true,
 *     "credentialSource": "service_account_json",
 *     "hasServiceAccountJson": true,
 *     "hasIndividualVars": false,
 *     "runtime": "nodejs",
 *     "time": "2026-01-01T00:00:00.000Z"
 *   }
 */

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

function basePayload() {
  return {
    ok: true,
    service: 'nearwave-push-server',
    status: 'ok',
    runtime: 'nodejs',
    time: new Date().toISOString(),
  };
}

module.exports = function healthHandler(req, res) {
  // 1. CORS.
  try {
    if (res && typeof res.setHeader === 'function') {
      for (const key of Object.keys(CORS_HEADERS)) {
        res.setHeader(key, CORS_HEADERS[key]);
      }
    }
  } catch (_) {
    // Header setting must never break the health probe.
  }

  // 2. Preflight.
  const method = String((req && req.method) || 'GET').toUpperCase();
  if (method === 'OPTIONS') {
    try {
      if (typeof res.writeHead === 'function') {
        res.writeHead(204, CORS_HEADERS);
      } else {
        res.statusCode = 204;
      }
      if (typeof res.end === 'function') res.end();
    } catch (_) {
      // Ignore.
    }
    return;
  }

  // 3. Method check.
  if (method !== 'GET' && method !== 'HEAD') {
    const body = JSON.stringify({ ok: false, error: 'Method not allowed' });
    try {
      if (typeof res.writeHead === 'function') {
        res.writeHead(405, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          ...CORS_HEADERS,
        });
      }
      if (typeof res.end === 'function') res.end(body);
    } catch (_) {
      // Ignore.
    }
    return;
  }

  // 4. Detect Firebase configuration WITHOUT loading firebase-admin.
  let firebaseConfigured = false;
  let credentialSource = 'none';
  let hasServiceAccountJson = false;
  let hasIndividualVars = false;
  let reason = null;

  try {
    // Lazy require of our own helper (it does not require firebase-admin at
    // import time; only pure env parsing runs here).
    // eslint-disable-next-line global-require
    const firebaseAdmin = require('../lib/firebaseAdmin');
    if (firebaseAdmin && typeof firebaseAdmin.getConfigStatus === 'function') {
      const status = firebaseAdmin.getConfigStatus(process.env) || {};
      firebaseConfigured = Boolean(status.firebaseConfigured);
      credentialSource = status.credentialSource || 'none';
      hasServiceAccountJson = Boolean(status.hasServiceAccountJson);
      hasIndividualVars = Boolean(status.hasIndividualVars);
      reason = status.reason || null;
    } else if (firebaseAdmin && typeof firebaseAdmin.isConfigured === 'function') {
      firebaseConfigured = Boolean(firebaseAdmin.isConfigured(process.env));
    }
  } catch (error) {
    firebaseConfigured = false;
    reason = `config check failed: ${error && error.message ? error.message : String(error)}`;
  }

  const payload = Object.assign(basePayload(), {
    firebaseConfigured,
    credentialSource,
    hasServiceAccountJson,
    hasIndividualVars,
    reason,
  });

  // 5. Always 200 JSON so the endpoint is a reliable liveness + config probe.
  try {
    if (method === 'HEAD') {
      if (typeof res.writeHead === 'function') {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          ...CORS_HEADERS,
        });
      }
      if (typeof res.end === 'function') res.end();
      return;
    }
    const body = JSON.stringify(payload);
    if (typeof res.writeHead === 'function') {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        ...CORS_HEADERS,
      });
      res.end(body);
    } else if (typeof res.status === 'function') {
      // Express-like fallback (not used on Vercel, kept for portability).
      res.status(200).json(payload);
    } else {
      res.statusCode = 200;
      res.end(body);
    }
  } catch (_) {
    // Even a broken response object must not crash the invocation.
  }
};
