'use strict';

/**
 * Standalone Node.js entrypoint (zero framework) for Render, Railway, Fly.io,
 * Coolify, a VPS or Docker.
 *
 * Lives in `bin/` (not the repo root) so Vercel does not auto-detect it as a
 * server entrypoint — on Vercel, `api/health.js` and `api/notify.js` are the
 * only serverless functions.
 *
 * Serves the exact same routes as the Vercel deployment:
 *   POST /api/notify
 *   GET  /api/health
 *
 * Startup is intentionally resilient: if Firebase credentials are missing the
 * server still boots and /api/health reports `configured: false`, while
 * /api/notify answers with a clear 500 so the mobile app's fire-and-forget
 * calls never break.
 */

const http = require('http');
const { URL } = require('url');

const { handleNotify, handleHealth } = require('../lib/notifyHandler');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';

function normalizePath(pathname) {
  if (!pathname) return '/';
  // Strip a trailing slash (except for root) so `/api/notify/` works too.
  return pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
}

const server = http.createServer(async (req, res) => {
  let pathname = '/';
  try {
    pathname = normalizePath(new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`).pathname);
  } catch (_) {
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'Bad request URL' }));
    return;
  }

  try {
    // Same paths as the Vercel deployment (which rewrites /notify and /health
    // to /api/notify and /api/health).
    if (pathname === '/api/notify' || pathname === '/notify') {
      await handleNotify(req, res);
      return;
    }
    if (pathname === '/api/health' || pathname === '/health' || pathname === '/') {
      await handleHealth(req, res);
      return;
    }
    res.writeHead(404, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(JSON.stringify({ ok: false, error: 'Not found' }));
  } catch (error) {
    // Last-resort guard: never crash the process on a single bad request.
    if (!res.headersSent) {
      res.writeHead(500, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
      });
    }
    res.end(JSON.stringify({ ok: false, error: 'Internal server error' }));
    // eslint-disable-next-line no-console
    console.error('[nearwave-push] unhandled error:', error);
  }
});

server.listen(PORT, HOST, () => {
  // eslint-disable-next-line no-console
  console.log(`[nearwave-push] listening on http://${HOST}:${PORT}`);
  // eslint-disable-next-line no-console
  console.log('[nearwave-push] routes: POST /api/notify (alias /notify), GET /api/health (alias /health)');
});

// Graceful shutdown for containers / PaaS.
function shutdown(signal) {
  // eslint-disable-next-line no-console
  console.log(`[nearwave-push] received ${signal}, shutting down…`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

module.exports = server;
