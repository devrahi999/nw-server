'use strict';

/**
 * Vercel serverless entrypoint: GET /api/health
 */

const { handleHealth } = require('../lib/notifyHandler');

module.exports = handleHealth;
