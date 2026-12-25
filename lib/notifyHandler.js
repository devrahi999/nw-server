'use strict';

/**
 * Framework-agnostic request handler shared by BOTH entrypoints:
 *   - Vercel serverless functions (`api/notify.js`, `api/health.js`)
 *   - the standalone Node HTTP server (`bin/standalone.js`)
 *
 * Notifications are triggered by the NearWave app itself (fire-and-forget)
 * after a wave is sent, a wave is accepted, or a chat message is sent. The
 * caller is authenticated with their Firebase ID token; the handler verifies
 * ownership/participation in Firestore before sending anything via FCM.
 */

const MAX_BODY_BYTES = 16 * 1024;
const MAX_PREVIEW_CHARS = 120;
const DEFAULT_ALIAS = 'Someone nearby';
const CHANNEL_ID = 'nearwave_messages';
const FALLBACK_WAVE_BODY = 'Tap to view and accept in Inbox';
const WAVE_ACCEPTED_BODY = 'Tap to start your 24h ephemeral chat';

const INVALID_TOKEN_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
]);

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
  };
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  const headers = Object.assign(
    {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
    corsHeaders()
  );
  res.writeHead(status, headers);
  res.end(body);
}

function applyCors(res) {
  const headers = corsHeaders();
  for (const key of Object.keys(headers)) {
    res.setHeader(key, headers[key]);
  }
}

/** Trims and truncates a preview string to a single short line. */
function cleanPreview(value, maxChars = MAX_PREVIEW_CHARS) {
  const text = String(value === undefined || value === null ? '' : value)
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function cleanAlias(value) {
  const alias = String(value === undefined || value === null ? '' : value).trim();
  return alias || DEFAULT_ALIAS;
}

/** Extracts a bearer token from the Authorization header. */
function bearerToken(req) {
  const header = req.headers && (req.headers.authorization || req.headers.Authorization);
  if (!header || typeof header !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return null;
  const token = match[1].trim();
  return token || null;
}

/** Reads and parses a JSON request body (handles pre-parsed Vercel bodies). */
async function readJsonBody(req) {
  if (req.body !== undefined && req.body !== null) {
    let parsed = req.body;
    if (typeof parsed === 'string' || Buffer.isBuffer(parsed)) {
      const text = Buffer.isBuffer(parsed) ? parsed.toString('utf8') : parsed;
      if (!text.trim()) return {};
      try {
        parsed = JSON.parse(text);
      } catch (_) {
        return null;
      }
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    return null;
  }

  const raw = await new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });

  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    return null;
  } catch (_) {
    return null;
  }
}

/** Lazily loads the shared firebase-admin bootstrap. */
function defaultGetAdmin() {
  // Lazy require so the module can be syntax-checked and unit-tested without
  // node_modules installed (tests inject a fake admin).
  // eslint-disable-next-line global-require
  return require('./firebaseAdmin').getAdmin();
}

/** Builds the FCM payload shared by all notification types. */
function buildFcmPayload({ token, title, body, data }) {
  const stringData = {};
  for (const key of Object.keys(data)) {
    if (data[key] !== undefined && data[key] !== null) {
      stringData[key] = String(data[key]);
    }
  }
  return {
    token,
    notification: { title, body },
    data: stringData,
    android: {
      priority: 'high',
      notification: {
        channelId: CHANNEL_ID,
        sound: 'default',
      },
    },
    apns: {
      headers: { 'apns-priority': '10' },
      payload: {
        aps: {
          alert: { title, body },
          sound: 'default',
        },
      },
    },
  };
}

/**
 * Creates the notify/health handlers around an injectable admin accessor so
 * the logic is unit-testable. Production callers use the default export.
 */
function createHandlers(options = {}) {
  const getAdmin = options.getAdmin || defaultGetAdmin;

  /** Clears a stale FCM token on `users/{uid}/private/meta`. */
  async function clearFcmToken(db, targetUid) {
    try {
      const admin = getAdmin();
      const metaRef = db
        .collection('users')
        .doc(targetUid)
        .collection('private')
        .doc('meta');
      const fieldDelete = admin.firestore.FieldValue.delete();
      try {
        await metaRef.update({ fcmToken: fieldDelete });
      } catch (_) {
        // Document may be missing — set with merge so it never throws.
        await metaRef.set({ fcmToken: fieldDelete }, { merge: true });
      }
    } catch (_) {
      // Best-effort cleanup only.
    }
  }

  /**
   * Reads `users/{targetUid}/private/meta` and decides whether a push may be
   * delivered. Returns `{ allow, token, reason }`.
   */
  async function resolveTarget(db, targetUid, callerUid) {
    const snap = await db
      .collection('users')
      .doc(targetUid)
      .collection('private')
      .doc('meta')
      .get();
    if (!snap.exists) return { allow: false, reason: 'no_token' };
    const meta = snap.data() || {};
    const blocked = Array.isArray(meta.blockedUids) ? meta.blockedUids : [];
    if (blocked.includes(callerUid)) {
      return { allow: false, reason: 'blocked' };
    }
    const token = typeof meta.fcmToken === 'string' ? meta.fcmToken.trim() : '';
    if (!token) return { allow: false, reason: 'no_token' };
    return { allow: true, token };
  }

  /** Reads the caller's public alias from `users/{callerUid}`. */
  async function resolveAlias(db, callerUid) {
    try {
      const snap = await db.collection('users').doc(callerUid).get();
      const data = (snap.exists && snap.data()) || {};
      return cleanAlias(data.alias);
    } catch (_) {
      return DEFAULT_ALIAS;
    }
  }

  /** Sends one FCM message and maps invalid-token errors to token cleanup. */
  async function sendFcm(db, targetUid, payload) {
    const admin = getAdmin();
    try {
      await admin.messaging().send(payload);
      return { sent: true };
    } catch (error) {
      const code = (error && error.code) || '';
      if (INVALID_TOKEN_CODES.has(code)) {
        await clearFcmToken(db, targetUid);
        return { sent: false, skipped: true, reason: 'invalid_token' };
      }
      throw error;
    }
  }

  // -------------------------------------------------------------------------
  // Wave sent → notify the recipient
  // -------------------------------------------------------------------------
  async function handleWaveSent(db, callerUid, body) {
    const targetUid = String(body.targetUid || '').trim();
    if (!targetUid) return { status: 400, payload: { ok: false, error: 'targetUid is required' } };
    if (targetUid === callerUid) {
      return { status: 400, payload: { ok: false, error: 'You cannot wave at yourself' } };
    }

    const waveSnap = await db.collection('waves').doc(`${callerUid}_${targetUid}`).get();
    if (!waveSnap.exists) {
      return { status: 404, payload: { ok: false, error: 'Wave not found' } };
    }
    const wave = waveSnap.data() || {};
    if (wave.fromUid !== callerUid || wave.status !== 'pending') {
      return { status: 403, payload: { ok: false, error: 'Wave is not pending or not owned by caller' } };
    }

    const target = await resolveTarget(db, targetUid, callerUid);
    if (!target.allow) {
      return { status: 200, payload: { ok: true, sent: false, skipped: true, reason: target.reason } };
    }

    const alias = await resolveAlias(db, callerUid);
    const note = cleanPreview(body.note, 120);
    const payload = buildFcmPayload({
      token: target.token,
      title: `New Wave from ${alias}`,
      body: note || FALLBACK_WAVE_BODY,
      data: { type: 'wave_sent', route: '/inbox', tab: 'waves', fromUid: callerUid },
    });
    const result = await sendFcm(db, targetUid, payload);
    return {
      status: 200,
      payload: Object.assign({ ok: true }, result),
    };
  }

  // -------------------------------------------------------------------------
  // Chat verification shared by wave_accepted + chat_message
  // -------------------------------------------------------------------------
  async function loadActiveChatFor(db, chatId, callerUid, targetUid) {
    if (!chatId) return { error: { status: 400, payload: { ok: false, error: 'chatId is required' } } };
    if (!targetUid) return { error: { status: 400, payload: { ok: false, error: 'targetUid is required' } } };
    if (targetUid === callerUid) {
      return { error: { status: 400, payload: { ok: false, error: 'Invalid targetUid' } } };
    }
    const chatSnap = await db.collection('chats').doc(chatId).get();
    if (!chatSnap.exists) {
      return { error: { status: 404, payload: { ok: false, error: 'Chat not found' } } };
    }
    const chat = chatSnap.data() || {};
    const participants = Array.isArray(chat.participants) ? chat.participants : [];
    if (
      chat.isEnded === true ||
      !participants.includes(callerUid) ||
      !participants.includes(targetUid)
    ) {
      return { error: { status: 403, payload: { ok: false, error: 'Not an active chat between caller and target' } } };
    }
    return { chat };
  }

  // -------------------------------------------------------------------------
  // Wave accepted → notify the original sender
  // -------------------------------------------------------------------------
  async function handleWaveAccepted(db, callerUid, body) {
    const chatId = String(body.chatId || '').trim();
    const targetUid = String(body.targetUid || '').trim();
    const loaded = await loadActiveChatFor(db, chatId, callerUid, targetUid);
    if (loaded.error) return loaded.error;

    const target = await resolveTarget(db, targetUid, callerUid);
    if (!target.allow) {
      return { status: 200, payload: { ok: true, sent: false, skipped: true, reason: target.reason } };
    }

    const alias = await resolveAlias(db, callerUid);
    const payload = buildFcmPayload({
      token: target.token,
      title: `${alias} accepted your wave`,
      body: WAVE_ACCEPTED_BODY,
      data: { type: 'wave_accepted', route: `/chat/${chatId}`, chatId },
    });
    const result = await sendFcm(db, targetUid, payload);
    return {
      status: 200,
      payload: Object.assign({ ok: true }, result),
    };
  }

  // -------------------------------------------------------------------------
  // Chat message → notify the other participant
  // -------------------------------------------------------------------------
  async function handleChatMessage(db, callerUid, body) {
    const chatId = String(body.chatId || '').trim();
    const targetUid = String(body.targetUid || '').trim();
    const loaded = await loadActiveChatFor(db, chatId, callerUid, targetUid);
    if (loaded.error) return loaded.error;

    const target = await resolveTarget(db, targetUid, callerUid);
    if (!target.allow) {
      return { status: 200, payload: { ok: true, sent: false, skipped: true, reason: target.reason } };
    }

    const alias = await resolveAlias(db, callerUid);
    const preview = cleanPreview(body.preview, MAX_PREVIEW_CHARS) || 'New message';
    const payload = buildFcmPayload({
      token: target.token,
      title: alias,
      body: preview,
      data: { type: 'chat_message', route: `/chat/${chatId}`, chatId },
    });
    const result = await sendFcm(db, targetUid, payload);
    return {
      status: 200,
      payload: Object.assign({ ok: true }, result),
    };
  }

  // -------------------------------------------------------------------------
  // POST /api/notify
  // -------------------------------------------------------------------------
  async function handleNotify(req, res) {
    try {
      await handleNotifyInner(req, res);
    } catch (error) {
      // Never let an unexpected exception turn into an unhandled serverless
      // crash: answer with a clean JSON 500 instead.
      try {
        if (!res.headersSent) {
          sendJson(res, 500, {
            ok: false,
            error: 'Unexpected server error',
            detail: error && error.message ? error.message : String(error),
          });
        } else if (typeof res.end === 'function') {
          res.end();
        }
      } catch (_) {
        // Give up quietly.
      }
    }
  }

  async function handleNotifyInner(req, res) {
    applyCors(res);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'Method not allowed' });
      return;
    }

    const token = bearerToken(req);
    if (!token) {
      sendJson(res, 401, { ok: false, error: 'Missing Authorization: Bearer <Firebase ID token>' });
      return;
    }

    let admin;
    try {
      admin = getAdmin();
    } catch (error) {
      sendJson(res, 500, {
        ok: false,
        error: 'Push server is not configured (missing Firebase credentials or firebase-admin)',
        detail: error && error.message ? error.message : String(error),
      });
      return;
    }

    let callerUid;
    try {
      const decoded = await admin.auth().verifyIdToken(token);
      callerUid = decoded && decoded.uid;
    } catch (_) {
      sendJson(res, 401, { ok: false, error: 'Invalid or expired Firebase ID token' });
      return;
    }
    if (!callerUid) {
      sendJson(res, 401, { ok: false, error: 'Invalid Firebase ID token' });
      return;
    }

    const body = await readJsonBody(req);
    if (body === null) {
      sendJson(res, 400, { ok: false, error: 'Request body must be a JSON object' });
      return;
    }

    const type = String(body.type || '').trim();
    if (!type) {
      sendJson(res, 400, { ok: false, error: 'type is required' });
      return;
    }

    const db = admin.firestore();
    let outcome;
    try {
      switch (type) {
        case 'wave_sent':
          outcome = await handleWaveSent(db, callerUid, body);
          break;
        case 'wave_accepted':
          outcome = await handleWaveAccepted(db, callerUid, body);
          break;
        case 'chat_message':
          outcome = await handleChatMessage(db, callerUid, body);
          break;
        default:
          outcome = { status: 400, payload: { ok: false, error: `Unsupported type: ${type}` } };
      }
    } catch (error) {
      outcome = {
        status: 502,
        payload: { ok: false, error: 'Push delivery failed', detail: error && error.message ? error.message : String(error) },
      };
    }

    sendJson(res, outcome.status, outcome.payload);
  }

  // -------------------------------------------------------------------------
  // GET /api/health (also /health via vercel.json rewrite)
  //
  // Deliberately lightweight and ZERO-CRASH: never requires firebase-admin,
  // never initializes Firebase, and always answers HTTP 200 JSON so the
  // deployment can be probed safely.
  // -------------------------------------------------------------------------
  async function handleHealth(req, res) {
    try {
      applyCors(res);
      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(res, 405, { ok: false, error: 'Method not allowed' });
        return;
      }

      let status = {
        firebaseConfigured: false,
        credentialSource: 'none',
        hasServiceAccountJson: false,
        hasIndividualVars: false,
        reason: 'health status unavailable',
      };
      try {
        // Lazy require of our own tiny helper (does NOT load firebase-admin).
        // eslint-disable-next-line global-require
        const firebaseAdmin = require('./firebaseAdmin');
        if (firebaseAdmin && typeof firebaseAdmin.getConfigStatus === 'function') {
          status = firebaseAdmin.getConfigStatus();
        } else if (firebaseAdmin && typeof firebaseAdmin.isConfigured === 'function') {
          status = { firebaseConfigured: Boolean(firebaseAdmin.isConfigured()) };
        }
      } catch (_) {
        status = { firebaseConfigured: false, reason: 'failed to read firebase config status' };
      }

      const payload = {
        ok: true,
        service: 'nearwave-push-server',
        firebaseConfigured: Boolean(status.firebaseConfigured),
        credentialSource: status.credentialSource || 'none',
        hasServiceAccountJson: Boolean(status.hasServiceAccountJson),
        hasIndividualVars: Boolean(status.hasIndividualVars),
        reason: status.reason || null,
        runtime: 'nodejs',
        time: new Date().toISOString(),
      };

      if (req.method === 'HEAD') {
        res.writeHead(
          200,
          Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, corsHeaders())
        );
        res.end();
        return;
      }
      sendJson(res, 200, payload);
    } catch (_) {
      // Absolute last resort — still a calm 200 JSON answer.
      try {
        sendJson(res, 200, {
          ok: true,
          service: 'nearwave-push-server',
          firebaseConfigured: false,
          credentialSource: 'none',
          time: new Date().toISOString(),
        });
      } catch (_) {
        // Response already ended / unusable — nothing more we can do.
      }
    }
  }

  return { handleNotify, handleHealth };
}

const defaultHandlers = createHandlers();

module.exports = {
  handleNotify: defaultHandlers.handleNotify,
  handleHealth: defaultHandlers.handleHealth,
  createHandlers,
  // Pure helpers exported for unit tests.
  cleanPreview,
  cleanAlias,
  bearerToken,
  buildFcmPayload,
  INVALID_TOKEN_CODES,
  MAX_PREVIEW_CHARS,
  DEFAULT_ALIAS,
  CHANNEL_ID,
};
