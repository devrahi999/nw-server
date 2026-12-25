'use strict';

/**
 * Vercel serverless entrypoint: POST /api/notify
 *
 * Delegates to the shared framework-agnostic handler in lib/notifyHandler.js.
 * On the standalone Node host (`server.js`) the same handler is mounted on the
 * same path, so client code never changes.
 */

const { handleNotify } = require('../lib/notifyHandler');

module.exports = handleNotify;
