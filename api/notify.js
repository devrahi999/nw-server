'use strict';

/**
 * Vercel Serverless Function: POST /api/notify (also POST /notify via rewrite).
 *
 * Pure CommonJS, self-contained standard `(req, res)` handler. All heavy work
 * (firebase-admin load, Firebase init) happens lazily inside the shared
 * handler in `lib/notifyHandler.js`, so importing this file never throws.
 * Every error path answers with clean JSON instead of crashing the invocation.
 */

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  };
  try {
    if (typeof res.writeHead === 'function') {
      res.writeHead(status, headers);
      res.end(body);
      return;
    }
  } catch (_) {
    // Fall through to the generic fallback below.
  }
  try {
    if (typeof res.status === 'function') {
      res.status(status).json(payload);
      return;
    }
    res.statusCode = status;
    res.end(body);
  } catch (_) {
    // Nothing else can be done.
  }
}

module.exports = async function notifyHandler(req, res) {
  try {
    // Lazy require so a missing dependency can never crash module evaluation.
    // eslint-disable-next-line global-require
    const { handleNotify } = require('../lib/notifyHandler');
    if (typeof handleNotify === 'function') {
      await handleNotify(req, res);
      return;
    }
    sendJson(res, 500, { ok: false, error: 'Notify handler is unavailable' });
  } catch (error) {
    sendJson(res, 500, {
      ok: false,
      error: 'Push server error',
      detail: error && error.message ? error.message : String(error),
    });
  }
};
