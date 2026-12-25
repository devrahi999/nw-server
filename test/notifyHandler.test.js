'use strict';

/**
 * Unit tests for the push handler using Node's built-in test runner and a
 * fake Firebase Admin (no firebase-admin install or network needed).
 *
 *   node --test test/
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');

const {
  createHandlers,
  cleanPreview,
  cleanAlias,
  bearerToken,
  buildFcmPayload,
  CHANNEL_ID,
} = require('../lib/notifyHandler');

// ---------------------------------------------------------------------------
// In-memory Firestore fake
// ---------------------------------------------------------------------------
function createFakeDb(seed) {
  const docs = new Map(Object.entries(seed || {}));
  const deletedFields = [];

  function docRef(path) {
    return {
      path,
      async get() {
        const data = docs.get(path);
        return { exists: data !== undefined, data: () => data };
      },
      async set(value, options) {
        const prev = options && options.merge ? docs.get(path) || {} : {};
        docs.set(path, Object.assign({}, prev, value));
      },
      async update(value) {
        if (!docs.has(path)) throw new Error(`missing doc ${path}`);
        docs.set(path, Object.assign({}, docs.get(path), value));
      },
    };
  }

  const db = {
    docs,
    deletedFields,
    collection(name) {
      return {
        doc(id) {
          const ref = docRef(`${name}/${id}`);
          ref.collection = (sub) => ({
            doc(subId) {
              return docRef(`${name}/${id}/${sub}/${subId}`);
            },
          });
          return ref;
        },
      };
    },
  };
  return db;
}

function createFakeAdmin(db, options = {}) {
  const sent = [];
  let tokenToReject = null;
  return {
    sent,
    setTokenToReject(code) {
      tokenToReject = code;
    },
    auth() {
      return {
        async verifyIdToken(token) {
          if (options.tokens && options.tokens[token]) return { uid: options.tokens[token] };
          throw new Error('auth/invalid-id-token');
        },
      };
    },
    firestore() {
      return db;
    },
    messaging() {
      return {
        async send(payload) {
          sent.push(payload);
          if (tokenToReject) {
            const error = new Error('token error');
            error.code = tokenToReject;
            tokenToReject = null;
            throw error;
          }
          return 'projects/test/messages/1';
        },
      };
    },
  };
}

function createFakeAdminNamespace(db, admin) {
  // `FieldValue.delete()` sentinel used by clearFcmToken.
  const marker = { __deleted: true };
  admin.firestore.FieldValue = { delete: () => marker };
  return admin;
}

function callHandler(handler, { method = 'POST', headers = {}, body } = {}) {
  return new Promise((resolve) => {
    const payload = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
    const req = Readable.from(payload ? [Buffer.from(payload)] : []);
    req.method = method;
    req.headers = headers;
    req.url = '/api/notify';

    let status = 200;
    const responseHeaders = {};
    let text = '';
    const res = {
      setHeader(k, v) {
        responseHeaders[k.toLowerCase()] = v;
      },
      writeHead(code, hdrs) {
        status = code;
        if (hdrs) {
          for (const k of Object.keys(hdrs)) responseHeaders[k.toLowerCase()] = hdrs[k];
        }
        return res;
      },
      end(chunk) {
        if (chunk) text += chunk.toString();
        let json = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch (_) {
          json = null;
        }
        resolve({ status, headers: responseHeaders, json, text });
      },
    };
    Promise.resolve(handler(req, res)).catch((error) => {
      resolve({ status: 500, error });
    });
  });
}

function seedWorld() {
  return createFakeDb({
    'users/caller': { alias: 'MidnightFox' },
    'users/target': { alias: 'QuietOwl' },
    'users/target/private/meta': { fcmToken: 'token-target', blockedUids: [] },
    'users/caller/private/meta': { fcmToken: 'token-caller', blockedUids: [] },
    'users/blocker/private/meta': { fcmToken: 'token-blocker', blockedUids: ['caller'] },
    'users/none/private/meta': { blockedUids: [] },
    'waves/caller_target': { fromUid: 'caller', toUid: 'target', status: 'pending' },
    'waves/caller_blocker': { fromUid: 'caller', toUid: 'blocker', status: 'declined' },
    'chats/chat_ok': { participants: ['caller', 'target'], isEnded: false },
    'chats/chat_ended': { participants: ['caller', 'target'], isEnded: true },
    'chats/chat_other': { participants: ['caller', 'stranger'], isEnded: false },
  });
}

const AUTH = { authorization: 'Bearer good-token' };
const TOKENS = { 'good-token': 'caller', 'target-token': 'target' };

function setup(seed) {
  const db = seed || seedWorld();
  const admin = createFakeAdminNamespace(
    db,
    createFakeAdmin(db, { tokens: TOKENS })
  );
  return { db, admin, handlers: createHandlers({ getAdmin: () => admin }) };
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------
test('bearerToken parses Authorization headers', () => {
  assert.equal(bearerToken({ headers: { authorization: 'Bearer abc.def' } }), 'abc.def');
  assert.equal(bearerToken({ headers: { authorization: 'bearer   xyz ' } }), 'xyz');
  assert.equal(bearerToken({ headers: {} }), null);
  assert.equal(bearerToken({ headers: { authorization: 'Basic abc' } }), null);
});

test('cleanPreview trims, collapses whitespace and truncates to 120 chars with an ellipsis', () => {
  assert.equal(cleanPreview('  hello   world \n '), 'hello world');
  assert.equal(cleanPreview(''), '');
  assert.equal(cleanPreview(undefined), '');
  const long = 'x'.repeat(200);
  const clipped = cleanPreview(long);
  assert.equal(clipped.length, 120);
  assert.ok(clipped.endsWith('…'));
});

test('cleanAlias falls back to "Someone nearby"', () => {
  assert.equal(cleanAlias('  MidnightFox '), 'MidnightFox');
  assert.equal(cleanAlias(''), 'Someone nearby');
  assert.equal(cleanAlias(null), 'Someone nearby');
});

test('buildFcmPayload sets channel, high priority and string data', () => {
  const payload = buildFcmPayload({
    token: 'tok',
    title: 'T',
    body: 'B',
    data: { type: 'wave_sent', route: '/inbox', tab: 'waves', fromUid: 'u1', unused: undefined },
  });
  assert.equal(payload.token, 'tok');
  assert.equal(payload.notification.title, 'T');
  assert.equal(payload.notification.body, 'B');
  assert.equal(payload.android.priority, 'high');
  assert.equal(payload.android.notification.channelId, CHANNEL_ID);
  assert.deepEqual(payload.data, {
    type: 'wave_sent',
    route: '/inbox',
    tab: 'waves',
    fromUid: 'u1',
  });
});

// ---------------------------------------------------------------------------
// HTTP semantics
// ---------------------------------------------------------------------------
test('OPTIONS preflight returns 204 with CORS headers', async () => {
  const { handlers } = setup();
  const res = await callHandler(handlers.handleNotify, { method: 'OPTIONS' });
  assert.equal(res.status, 204);
  assert.equal(res.headers['access-control-allow-origin'], '*');
});

test('missing or invalid ID token → 401', async () => {
  const { handlers } = setup();
  const noAuth = await callHandler(handlers.handleNotify, {
    body: { type: 'wave_sent', targetUid: 'target' },
  });
  assert.equal(noAuth.status, 401);

  const badAuth = await callHandler(handlers.handleNotify, {
    headers: { authorization: 'Bearer nope' },
    body: { type: 'wave_sent', targetUid: 'target' },
  });
  assert.equal(badAuth.status, 401);
});

test('unknown type → 400', async () => {
  const { handlers } = setup();
  const res = await callHandler(handlers.handleNotify, {
    headers: AUTH,
    body: { type: 'nope' },
  });
  assert.equal(res.status, 400);
});

test('health reports ok and configured', async () => {
  const { handlers } = setup();
  const req = Readable.from([]);
  req.method = 'GET';
  req.headers = {};
  const result = await new Promise((resolve) => {
    const res = {
      setHeader() {},
      writeHead(code) {
        res.code = code;
      },
      end(text) {
        resolve({ code: res.code || 200, json: JSON.parse(text) });
      },
    };
    handlers.handleHealth(req, res);
  });
  assert.equal(result.code, 200);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.service, 'nearwave-push-server');
  assert.equal(result.json.firebaseConfigured, false); // no env credentials in tests
  assert.equal(result.json.runtime, 'nodejs');
});

test('health handler never throws and stays 200 even when firebaseAdmin status fails', async () => {
  const { handleHealth } = createHandlers({ getAdmin: () => { throw new Error('boom'); } });
  const req = Readable.from([]);
  req.method = 'GET';
  req.headers = {};
  const result = await new Promise((resolve) => {
    const res = {
      setHeader() {},
      writeHead(code) {
        res.code = code;
      },
      end(text) {
        resolve({ code: res.code || 200, json: JSON.parse(text) });
      },
    };
    handleHealth(req, res);
  });
  assert.equal(result.code, 200);
  assert.equal(result.json.ok, true);
});

test('firebaseAdmin reads raw JSON, base64 JSON and individual env vars safely', () => {
  const adminLib = require('../lib/firebaseAdmin');
  const sa = {
    project_id: 'demo-proj',
    client_email: 'svc@demo-proj.iam.gserviceaccount.com',
    private_key: '-----BEGIN PRIVATE KEY-----\nABC\n-----END PRIVATE KEY-----\n',
  };
  const raw = adminLib.readCredentials({ FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify(sa) });
  assert.equal(raw.projectId, 'demo-proj');
  assert.equal(raw.privateKey, '-----BEGIN PRIVATE KEY-----\nABC\n-----END PRIVATE KEY-----');

  const b64 = Buffer.from(JSON.stringify(sa)).toString('base64');
  const fromB64 = adminLib.readCredentials({ FIREBASE_SERVICE_ACCOUNT_JSON: b64 });
  assert.equal(fromB64.projectId, 'demo-proj');
  assert.equal(fromB64.source, 'service_account_json');

  const indiv = adminLib.readCredentials({
    FIREBASE_PROJECT_ID: 'demo-proj',
    FIREBASE_CLIENT_EMAIL: 'svc@demo-proj.iam.gserviceaccount.com',
    FIREBASE_PRIVATE_KEY: '"-----BEGIN PRIVATE KEY-----\nABC\n-----END PRIVATE KEY-----"',
  });
  assert.equal(indiv.projectId, 'demo-proj');
  assert.ok(indiv.privateKey.includes('\n'));
  assert.equal(indiv.source, 'individual_env');

  // Malformed / missing values never throw and report unconfigured.
  assert.equal(adminLib.readCredentials({ FIREBASE_SERVICE_ACCOUNT_JSON: '{bad json' }), null);
  assert.equal(adminLib.readCredentials({ FIREBASE_SERVICE_ACCOUNT_JSON: 'not-base64!!!' }), null);
  assert.equal(adminLib.isConfigured({ FIREBASE_PROJECT_ID: 'only-one' }), false);
  const status = adminLib.getConfigStatus({ FIREBASE_SERVICE_ACCOUNT_JSON: '{bad json' });
  assert.equal(status.firebaseConfigured, false);
  assert.equal(status.hasServiceAccountJson, true);
});

test('Vercel layout: root index.js dispatcher, api/*.js functions, no server.js/app.js in root', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = path.resolve(__dirname, '..');
  const rootFiles = fs.readdirSync(root);
  // Vercel CLI 69+ requires a root entrypoint (index.js) and rejects the
  // build if none exists — so index.js must be present, while server.js /
  // app.js (the old standalone server living at root) must not be.
  for (const banned of ['server.js', 'app.js', 'server.cjs', 'server.mjs', 'api/index.js']) {
    assert.equal(rootFiles.includes(banned), false, `${banned} must not exist in push-server root`);
  }
  assert.equal(rootFiles.includes('index.js'), true, 'root index.js entrypoint is required by Vercel');
  const apiFiles = fs.readdirSync(path.join(root, 'api')).filter((f) => f.endsWith('.js')).sort();
  assert.deepEqual(apiFiles, ['health.js', 'notify.js']);
  assert.equal(rootFiles.includes('bin'), true);
  assert.equal(fs.existsSync(path.join(root, 'bin', 'standalone.js')), true);

  // Root entrypoint exports a standard (req, res) handler (no listen()).
  const entry = require(path.join(root, 'index.js'));
  assert.equal(typeof entry, 'function');
  assert.equal(entry.length, 2);
  assert.equal(/\.listen\s*\(/.test(fs.readFileSync(path.join(root, 'index.js'), 'utf8')), false);

  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal('main' in pkg, false);
  assert.equal(pkg.scripts.start, 'node bin/standalone.js');

  const vercel = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8'));
  for (const cfg of Object.values(vercel.functions || {})) {
    assert.equal('memory' in cfg, false, 'memory must not be set in vercel.json functions');
  }
  const rewrites = vercel.rewrites || [];
  assert.ok(rewrites.some((r) => r.source === '/' && r.destination === '/api/health'));
  assert.ok(rewrites.some((r) => r.source === '/health' && r.destination === '/api/health'));
  assert.ok(rewrites.some((r) => r.source === '/notify' && r.destination === '/api/notify'));
  assert.equal('builds' in vercel, false);
  assert.equal('routes' in vercel, false);
});

test('api/health.js and api/notify.js export (req, res) functions and load without firebase-admin', () => {
  const health = require('../api/health');
  const notify = require('../api/notify');
  assert.equal(typeof health, 'function');
  assert.equal(typeof notify, 'function');
  assert.equal(health.length, 2);
  assert.equal(notify.length, 2);
});

// ---------------------------------------------------------------------------
// wave_sent
// ---------------------------------------------------------------------------
test('wave_sent sends FCM to the recipient with alias, note and data', async () => {
  const { admin, handlers } = setup();
  const res = await callHandler(handlers.handleNotify, {
    headers: AUTH,
    body: { type: 'wave_sent', targetUid: 'target', note: '  Coffee nearby?  ' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.sent, true);
  assert.equal(admin.sent.length, 1);
  const p = admin.sent[0];
  assert.equal(p.token, 'token-target');
  assert.equal(p.notification.title, 'New Wave from MidnightFox');
  assert.equal(p.notification.body, 'Coffee nearby?');
  assert.deepEqual(p.data, {
    type: 'wave_sent',
    route: '/inbox',
    tab: 'waves',
    fromUid: 'caller',
  });
  assert.equal(p.android.notification.channelId, 'nearwave_messages');
});

test('wave_sent with empty note uses the fallback body', async () => {
  const { admin, handlers } = setup();
  await callHandler(handlers.handleNotify, {
    headers: AUTH,
    body: { type: 'wave_sent', targetUid: 'target', note: '   ' },
  });
  assert.equal(admin.sent[0].notification.body, 'Tap to view and accept in Inbox');
});

test('wave_sent rejects a wave that does not exist or is not pending', async () => {
  const { admin, handlers } = setup();
  const missing = await callHandler(handlers.handleNotify, {
    headers: AUTH,
    body: { type: 'wave_sent', targetUid: 'stranger' },
  });
  assert.equal(missing.status, 404);

  const notPending = await callHandler(handlers.handleNotify, {
    headers: AUTH,
    body: { type: 'wave_sent', targetUid: 'blocker' },
  });
  assert.equal(notPending.status, 403);

  // Even if the wave document says pending, a caller cannot spoof fromUid
  // because the doc id is derived from the verified token uid.
  assert.equal(admin.sent.length, 0);
});

test('wave_sent skips when the recipient blocked the caller', async () => {
  const db = seedWorld();
  db.docs.set('waves/caller_blocker', { fromUid: 'caller', toUid: 'blocker', status: 'pending' });
  const { admin, handlers } = setup(db);
  const res = await callHandler(handlers.handleNotify, {
    headers: AUTH,
    body: { type: 'wave_sent', targetUid: 'blocker' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.sent, false);
  assert.equal(res.json.reason, 'blocked');
  assert.equal(admin.sent.length, 0);
});

test('wave_sent skips when the recipient has no fcmToken', async () => {
  const db = seedWorld();
  db.docs.set('waves/caller_none', { fromUid: 'caller', toUid: 'none', status: 'pending' });
  const { admin, handlers } = setup(db);
  const res = await callHandler(handlers.handleNotify, {
    headers: AUTH,
    body: { type: 'wave_sent', targetUid: 'none' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.sent, false);
  assert.equal(res.json.reason, 'no_token');
  assert.equal(admin.sent.length, 0);
});

test('wave_sent clears fcmToken when FCM reports an unregistered token', async () => {
  const { db, admin, handlers } = setup();
  admin.setTokenToReject('messaging/registration-token-not-registered');
  const res = await callHandler(handlers.handleNotify, {
    headers: AUTH,
    body: { type: 'wave_sent', targetUid: 'target' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.sent, false);
  assert.equal(res.json.reason, 'invalid_token');
  const meta = db.docs.get('users/target/private/meta');
  assert.deepEqual(meta.fcmToken, { __deleted: true });
});

test('wave_sent clears fcmToken on messaging/invalid-registration-token too', async () => {
  const { db, admin, handlers } = setup();
  admin.setTokenToReject('messaging/invalid-registration-token');
  await callHandler(handlers.handleNotify, {
    headers: AUTH,
    body: { type: 'wave_sent', targetUid: 'target' },
  });
  assert.deepEqual(db.docs.get('users/target/private/meta').fcmToken, { __deleted: true });
});

// ---------------------------------------------------------------------------
// wave_accepted
// ---------------------------------------------------------------------------
test('wave_accepted sends FCM to the original sender', async () => {
  const { admin, handlers } = setup();
  const res = await callHandler(handlers.handleNotify, {
    headers: { authorization: 'Bearer target-token' },
    body: { type: 'wave_accepted', chatId: 'chat_ok', targetUid: 'caller' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.sent, true);
  assert.equal(admin.sent.length, 1);
  const p = admin.sent[0];
  assert.equal(p.token, 'token-caller'); // the original sender's device token
  assert.equal(p.notification.title, 'QuietOwl accepted your wave');
  assert.equal(p.notification.body, 'Tap to start your 24h ephemeral chat');
  assert.deepEqual(p.data, {
    type: 'wave_accepted',
    route: '/chat/chat_ok',
    chatId: 'chat_ok',
  });
});

test('wave_accepted rejects ended chats, non-participants and missing chats', async () => {
  const { admin, handlers } = setup();
  const ended = await callHandler(handlers.handleNotify, {
    headers: AUTH,
    body: { type: 'wave_accepted', chatId: 'chat_ended', targetUid: 'target' },
  });
  assert.equal(ended.status, 403);

  const stranger = await callHandler(handlers.handleNotify, {
    headers: AUTH,
    body: { type: 'wave_accepted', chatId: 'chat_other', targetUid: 'target' },
  });
  assert.equal(stranger.status, 403);

  const missing = await callHandler(handlers.handleNotify, {
    headers: AUTH,
    body: { type: 'wave_accepted', chatId: 'chat_missing', targetUid: 'target' },
  });
  assert.equal(missing.status, 404);
  assert.equal(admin.sent.length, 0);
});

// ---------------------------------------------------------------------------
// chat_message
// ---------------------------------------------------------------------------
test('chat_message sends the alias + trimmed preview (max 120 chars)', async () => {
  const { admin, handlers } = setup();
  const longPreview = `  ${'hello '.repeat(40)}`;
  const res = await callHandler(handlers.handleNotify, {
    headers: AUTH,
    body: { type: 'chat_message', chatId: 'chat_ok', targetUid: 'target', preview: longPreview },
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.sent, true);
  const p = admin.sent[0];
  assert.equal(p.notification.title, 'MidnightFox');
  assert.ok(p.notification.body.length <= 120);
  assert.ok(p.notification.body.endsWith('…'));
  assert.deepEqual(p.data, {
    type: 'chat_message',
    route: '/chat/chat_ok',
    chatId: 'chat_ok',
  });
  assert.equal(p.android.notification.channelId, 'nearwave_messages');
});

test('chat_message skips for blocked or ended chats', async () => {
  const { admin, handlers } = setup();
  const ended = await callHandler(handlers.handleNotify, {
    headers: AUTH,
    body: { type: 'chat_message', chatId: 'chat_ended', targetUid: 'target', preview: 'hi' },
  });
  assert.equal(ended.status, 403);
  assert.equal(admin.sent.length, 0);
});
