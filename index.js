'use strict';

/**
 * Root Node entrypoint for Vercel.
 *
 * Vercel CLI 69+ auto-detects a root entrypoint (`index.js`, `server.js`,
 * `app.js`, or `package.json#main`) and uses it for the Node serverless
 * runtime. This file is a plain `(req, res)` handler that simply dispatches to
 * the shared handlers — it never calls `listen()` and never crashes the
 * invocation.
 *
 * Routes (same as the Vercel rewrites and `bin/standalone.js`):
 *   GET  /, /health, /api/health   → health JSON (always 200)
 *   POST /notify, /api/notify      → push notification relay
 *   OPTIONS *                      → CORS preflight (204)
 *   anything else                  → 404 JSON
 */

const { handleHealth, handleNotify } = require('./lib/notifyHandler');

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

function normalizePathname(rawUrl) {
  let pathname = '/';
  try {
    const parsed = new URL(rawUrl || '/', 'http://localhost');
    pathname = parsed.pathname || '/';
  } catch (_) {
    pathname = '/';
  }
  if (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.slice(0, -1);
  return pathname;
}

module.exports = async function nearwavePushEntrypoint(req, res) {
  const method = String((req && req.method) || 'GET').toUpperCase();
  const pathname = normalizePathname(req && req.url);

  try {
    if (method === 'OPTIONS') {
      if (res && typeof res.writeHead === 'function') {
        res.writeHead(204, CORS_HEADERS);
      } else if (res) {
        res.statusCode = 204;
      }
      if (res && typeof res.end === 'function') res.end();
      return;
    }

    if (pathname === '/api/notify' || pathname === '/notify') {
      await handleNotify(req, res);
      return;
    }
    if (pathname === '/' || pathname === '/health' || pathname === '/api/health') {
      await handleHealth(req, res);
      return;
    }

    const body = JSON.stringify({ ok: false, error: 'Not found', path: pathname });
    if (res && typeof res.writeHead === 'function') {
      res.writeHead(404, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, CORS_HEADERS));
    } else if (res) {
      res.statusCode = 404;
    }
    if (res && typeof res.end === 'function') res.end(body);
  } catch (error) {
    try {
      if (res && !res.headersSent && typeof res.writeHead === 'function') {
        res.writeHead(500, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, CORS_HEADERS));
      }
      if (res && typeof res.end === 'function') {
        res.end(JSON.stringify({ ok: false, error: 'Server error', detail: error && error.message ? error.message : String(error) }));
      }
    } catch (_) {
      // Never crash the invocation.
    }
  }
};
