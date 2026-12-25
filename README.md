# NearWave Push Server

A tiny, zero-framework Firebase Cloud Messaging relay for the NearWave app.
The app calls it (fire-and-forget) after a wave is sent, a wave is accepted, or
a chat message is sent, and it delivers the notification to the recipient's
device.

The **same folder** deploys as-is to:

- **Vercel** (serverless functions in `api/`), and
- **any Node.js host** — Render, Railway, Fly.io, Coolify, a VPS or Docker
  (`bin/standalone.js`, Node 26).

## Endpoints

| Method | Path          | Purpose                                            |
| ------ | ------------- | -------------------------------------------------- |
| `POST` | `/api/notify` | Send a notification (requires Firebase ID token)   |
| `GET`  | `/api/health` | Health check (`{ ok, firebaseConfigured, ... }`)   |
| `POST` | `/notify`     | Alias for `/api/notify` (via `vercel.json` rewrite) |
| `GET`  | `/health`     | Alias for `/api/health` (via `vercel.json` rewrite) |

### `POST /api/notify`

Headers:

```
Authorization: Bearer <Firebase ID token from the signed-in app user>
Content-Type: application/json
```

Body (`type` is one of `wave_sent`, `wave_accepted`, `chat_message`):

```jsonc
// 1. Someone sent the caller a wave → notify the recipient
{ "type": "wave_sent", "targetUid": "<recipient uid>", "note": "optional icebreaker" }

// 2. The caller accepted a wave → notify the original sender
{ "type": "wave_accepted", "chatId": "<chatId>", "targetUid": "<original sender uid>" }

// 3. The caller sent a chat message → notify the other participant
{ "type": "chat_message", "chatId": "<chatId>", "targetUid": "<other uid>", "preview": "Hey!" }
```

Security / validation performed server-side before any push is sent:

- The caller is identified **only** from the verified Firebase ID token
  (`admin.auth().verifyIdToken`), never from the request body.
- `wave_sent` requires `waves/{callerUid}_{targetUid}` to exist with
  `fromUid == callerUid` and `status == 'pending'`.
- `wave_accepted` / `chat_message` require `chats/{chatId}` to exist with
  `isEnded == false` and both `callerUid` and `targetUid` in `participants`.
- The target's `users/{targetUid}/private/meta` is checked: the push is skipped
  if `callerUid` is in `blockedUids` or if `fcmToken` is missing.
- The caller's alias is read from `users/{callerUid}` (fallback
  `"Someone nearby"`).
- Invalid / unregistered FCM tokens
  (`messaging/registration-token-not-registered`,
  `messaging/invalid-registration-token`) are automatically removed from
  `users/{targetUid}/private/meta.fcmToken`.

FCM payloads use Android channel `nearwave_messages` at high priority:

| `type`          | Title                        | Body                                           | `data`                                                            |
| --------------- | ---------------------------- | ---------------------------------------------- | ----------------------------------------------------------------- |
| `wave_sent`     | `New Wave from {alias}`      | trimmed note or `Tap to view and accept in Inbox` | `{ type, route: "/inbox", tab: "waves", fromUid }`             |
| `wave_accepted` | `{alias} accepted your wave` | `Tap to start your 24h ephemeral chat`         | `{ type, route: "/chat/{chatId}", chatId }`                       |
| `chat_message`  | `{alias}`                    | trimmed preview (max 120 chars)                | `{ type, route: "/chat/{chatId}", chatId }`                       |

## 1. Get a Firebase service account

1. Open the [Firebase Console](https://console.firebase.google.com/) → your
   NearWave project → **Project settings** → **Service accounts**.
2. Click **Generate new private key** and download the JSON file.
3. Keep it secret — it has admin access to your project.

You can pass it to the server in either form:

- **Single env var**: `FIREBASE_SERVICE_ACCOUNT_JSON` = the JSON text (one
  line) or its base64 encoding (`base64 -w0 serviceAccount.json`).
- **Three env vars**: `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`,
  `FIREBASE_PRIVATE_KEY` (literal `\n` escapes are fine — the server fixes
  them).

## 2. Deploy to Vercel

```bash
cd push-server
npm install -g vercel     # once
vercel login              # once
vercel                    # first deploy (preview)
```

Or import the `push-server` folder as a project in the Vercel dashboard
(Framework preset: **Other**, Root Directory: `push-server`).

Then add the environment variables in **Vercel → Project → Settings →
Environment Variables** (for Production, Preview and Development):

- `FIREBASE_SERVICE_ACCOUNT_JSON` (or the three `FIREBASE_*` variables).

Redeploy after adding them (`vercel --prod` or **Redeploy** in the dashboard).
Vercel auto-detects `api/notify.js` and `api/health.js`; `vercel.json` sets the
memory/duration limits and CORS headers.

Verify:

```bash
curl https://<your-project>.vercel.app/health
# or: curl https://<your-project>.vercel.app/api/health
# → {"ok":true,"service":"nearwave-push-server","status":"ok","firebaseConfigured":true,
#    "credentialSource":"service_account_json","hasServiceAccountJson":true,
#    "hasIndividualVars":false,"reason":null,"runtime":"nodejs","time":"..."}
```

`/api/health` is a pure CommonJS, zero-dependency `(req, res)` function: it does
not load `firebase-admin` and never initializes Firebase, so it always answers
HTTP 200 JSON. If `firebaseConfigured` is `false`, check the `reason` field and
`hasServiceAccountJson` / `hasIndividualVars` to see which env vars Vercel sees.

Your base URL is `https://<your-project>.vercel.app` (no trailing slash).

## 3. Deploy to any Node.js host (Render, Railway, Fly.io, Coolify, VPS, Docker)

The folder runs directly with Node 26 (matching Vercel `engines.node: 26.x`):

```bash
cd push-server
npm install
export FIREBASE_SERVICE_ACCOUNT_JSON="$(cat /path/to/serviceAccount.json)"   # or the three vars
npm start          # → node bin/standalone.js, listens on PORT (default 3000)
```

- **Render / Railway / Coolify**: create a new Web Service from this repo with
  **Root Directory = `push-server`**, Build Command `npm install`, Start
  Command `npm start`, and add the `FIREBASE_*` env vars. The platform injects
  `PORT` automatically.
- **Fly.io**: `fly launch` from inside `push-server` (it detects the
  `Dockerfile`), then `fly secrets set FIREBASE_SERVICE_ACCOUNT_JSON=...`.
- **Docker / VPS**:

  ```bash
  docker build -t nearwave-push ./push-server
  docker run -d --name nearwave-push -p 3000:3000 \
    -e FIREBASE_SERVICE_ACCOUNT_JSON="$(cat serviceAccount.json)" \
    nearwave-push
  ```

Verify: `curl http://<host>:3000/api/health`.

## 4. Point the NearWave app at it

In the Flutter project, open `lib/core/constants/app_constants.dart` and set
`pushServerBaseUrl` to your deployed base URL (for example
`https://nearwave-push.vercel.app`), or pass it at build time:

```bash
flutter build apk --release --dart-define=PUSH_SERVER_URL=https://nearwave-push.vercel.app
```

If `pushServerBaseUrl` is empty, the app silently skips push triggers — nothing
breaks.

## How Vercel invokes the functions (why it is reliable)

* Every `.js` file is plain **CommonJS** (`require` / `module.exports`) with
  `'use strict'` and there is **no** `"type": "module"` in `package.json`.
* `api/health.js`, `api/notify.js` and the root `index.js` each export a
  standard `(req, res) => …` handler directly (no wrapper object, no
  `default` export).
* `vercel.json` uses only `functions`, `rewrites` and `headers` — no legacy
  `builds`, `routes`, `runtime` or `memory` settings (memory is not configurable
  on Active CPU billing), and it never routes traffic through
  `bin/standalone.js` (which is only for standalone Node/VPS/Docker hosts).
* The standalone server lives at `bin/standalone.js` — NOT `server.js` /
  `app.js` in the root — so Vercel CLI 69+ never auto-detects it as a raw
  server entrypoint. `package.json` has no `"main"` field, and `engines.node`
  is pinned to `26.x` (matching Vercel's supported Node.js version).
* The root `index.js` is a tiny stateless `(req, res)` **dispatcher** (never
  calls `listen()`). Vercel CLI 69+ requires a root entrypoint to build a
  Node project, so `index.js` simply forwards `/` + `/health` + `/api/health`
  to the health handler and `/notify` + `/api/notify` to the notify handler
  — the exact same code paths as `api/health.js`, `api/notify.js` and
  `bin/standalone.js`.
* Rewrites make `/`, `/health` → `/api/health` and `/notify` → `/api/notify`,
  so opening the deployment root in a browser returns HTTP 200 JSON.
* `firebase-admin` is required lazily inside `getAdmin()` — importing any
  module never throws, even when `node_modules` is missing or env vars are
  absent. `/api/notify` answers clean JSON errors (401/400/500/502) instead of
  crashing the serverless invocation.

## 5. Local testing

```bash
cd push-server
npm run check      # node --check on every .js file
npm test           # unit tests for the handler (no Firebase needed)
node bin/standalone.js     # with FIREBASE_* env vars set
```

A real send needs a signed-in NearWave user's ID token and a registered device
token — the app writes `fcmToken` to `users/{uid}/private/meta` on first Home
launch. For manual tests:

```bash
curl -X POST http://localhost:3000/api/notify \
  -H "Authorization: Bearer <firebase-id-token>" \
  -H "Content-Type: application/json" \
  -d '{"type":"wave_sent","targetUid":"<recipient-uid>","note":"Hi!"}'
```

## Firestore rules note

The push server uses the Firebase Admin SDK (service account), which bypasses
`firestore.rules`. The app itself only writes its own `fcmToken` to
`users/{uid}/private/meta`, which is already owner-only in `firestore.rules`
(`match /private/{doc} { allow read, write: if isSelf(uid); }`). No rule
changes are required for push notifications.
