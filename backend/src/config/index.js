require('dotenv').config();

// Parse "6:7,12:3" → Map { 6 → 7, 12 → 3 }. Silently ignores malformed entries
// so a typo in one pair doesn't nuke the whole config.
function parseTenantMap(raw) {
  const out = new Map();
  for (const part of String(raw).split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const [a, b] = trimmed.split(':').map(function (s) { return s.trim(); });
    const fmTid = Number(a);
    const pcId = Number(b);
    if (Number.isFinite(fmTid) && fmTid > 0 && Number.isFinite(pcId) && pcId > 0) {
      out.set(fmTid, pcId);
    }
  }
  return out;
}

// SSO integrator registry. One entry per app that can hand users into FMS.
// Each new app = add its slug to SSO_APP_IDS and set SSO_<SLUG>_* env vars.
// Embassy keeps its original EMBASSY_* vars (no .env churn for it).
function ssoAppFromEnv(id) {
  const U = id.toUpperCase();
  return {
    alg:           process.env[`SSO_${U}_ALG`] || 'HS256',           // HS256 (shared secret) or RS256 (public key)
    secret:        process.env[`SSO_${U}_SECRET`] || '',
    publicKey:    (process.env[`SSO_${U}_PUBLIC_KEY`] || '').replace(/\\n/g, '\n') || null,
    issuer:        process.env[`SSO_${U}_ISSUER`] || id,
    audience:      process.env[`SSO_${U}_AUDIENCE`] || 'fms',
    identityClaim: process.env[`SSO_${U}_IDENTITY`] || 'email',       // which JWT claim identifies the user
    resolveBy:     process.env[`SSO_${U}_RESOLVE_BY`] || 'email',     // 'email' | 'external_id'
    postLoginPath: process.env[`SSO_${U}_POST_LOGIN`] || process.env.SSO_POST_LOGIN_PATH || '/overview',
    enabled:       String(process.env[`SSO_${U}_ENABLED`] || 'true').toLowerCase() !== 'false',
  };
}
function buildSsoApps() {
  const apps = {};
  // Every app (Embassy included) comes from SSO_APP_IDS + its SSO_<SLUG>_* vars.
  for (const raw of String(process.env.SSO_APP_IDS || '').split(',')) {
    const id = raw.trim().toLowerCase();
    if (id) apps[id] = ssoAppFromEnv(id);
  }
  return apps;
}

const config = {
  port: parseInt(process.env.PORT || '4000', 10),
  nodeEnv: process.env.NODE_ENV || 'development',
  corsOrigin: process.env.CORS_ORIGIN || '*',
  db: {
    host: process.env.DB_HOST || '127.0.0.1',
    port: parseInt(process.env.DB_PORT || '3306', 10),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'socampus_fm',
    connectionLimit: parseInt(process.env.DB_CONNECTION_LIMIT || '10', 10),
  },
  jwt: {
    secret: process.env.JWT_SECRET || 'change-me',
    expiresIn: process.env.JWT_EXPIRES_IN || '12h',
  },
  // Embassy SSO handoff. Embassy mints a short-lived HS256 JWT signed with
  // a shared secret; FMS verifies it with the same secret and exchanges it
  // for an FMS JWT via POST /api/auth/sso/embassy.
  //
  // Shared secret must be identical on both sides (Embassy and FMS). Treat
  // it like a password — rotate periodically, never commit, never log.
  //
  // Testing locally: set EMBASSY_SHARED_SECRET to any random string and use
  // `node backend/scripts/mint-test-handoff.js --email <user_email>` to
  // mint tokens as if Embassy sent them.
  embassy: {
    ssoEnabled:   String(process.env.EMBASSY_SSO_ENABLED || 'false').toLowerCase() === 'true',
    sharedSecret: process.env.EMBASSY_SHARED_SECRET || '',
    issuer:       process.env.EMBASSY_ISSUER   || 'embassy',
    audience:     process.env.EMBASSY_AUDIENCE || 'fms',
    // Clock skew tolerance between Embassy's server clock and FMS's.
    // ±60 seconds is standard; raise if servers aren't NTP-synced.
    clockToleranceSec: parseInt(process.env.EMBASSY_CLOCK_TOLERANCE_SEC || '60', 10),
    // Embassy's REST base for server-to-server calls made BY FMS (pantry
    // orders: POST <apiUrl>/fms/pantry/order). Authenticated with the same
    // shared secret, sent as X-FMS-Secret. Empty -> ordering is disabled.
    //   dev:  https://embassydev.mobilisepro.com/be/api
    //   prod: https://embassy.mobilisepro.com/be/api   (confirm with Embassy team)
    apiUrl:       String(process.env.EMBASSY_API_URL || '').replace(/\/+$/, ''),
    apiTimeoutMs: parseInt(process.env.EMBASSY_API_TIMEOUT_MS || '8000', 10),
  },
  // Embassy SSO handshake landing (POST /api/sso/embassy + GET .../land).
  // publicOrigin is the browser-facing FMS origin (SPA + API same origin behind
  // nginx). In local dev set FMS_PUBLIC_ORIGIN=http://localhost:5173 and
  // SSO_COOKIE_SECURE=false (Secure cookies won't set over plain http).
  sso: {
    publicOrigin: process.env.FMS_PUBLIC_ORIGIN || 'https://fmsdev.onmobilise.com',
    postLoginPath: process.env.SSO_POST_LOGIN_PATH || '/overview', // default; overridable per app
    stTtlSec:     parseInt(process.env.SSO_ST_TTL_SEC || '120', 10),
    cookieName:   process.env.SSO_COOKIE_NAME || 'fm_session',
    cookieSecure: String(process.env.SSO_COOKIE_SECURE || 'true').toLowerCase() !== 'false',
    maxHandshakeAgeSec: parseInt(process.env.SSO_MAX_HANDSHAKE_AGE_SEC || '300', 10), // ≤ 5 min
    clockToleranceSec: parseInt(process.env.SSO_CLOCK_TOLERANCE_SEC || '60', 10),     // ±60s skew
    // Per-app registry. Routes: POST /api/sso/<slug> + GET /api/sso/<slug>/land.
    apps: buildSsoApps(),
  },
  // Embassy SSO handshake landing (POST /api/sso/embassy + GET .../land).
  // publicOrigin is the browser-facing FMS origin (SPA + API same origin behind
  // nginx). In local dev set FMS_PUBLIC_ORIGIN=http://localhost:5173 and
  // SSO_COOKIE_SECURE=false (Secure cookies won't set over plain http).
  sso: {
    publicOrigin: process.env.FMS_PUBLIC_ORIGIN || 'https://fmsdev.onmobilise.com',
    postLoginPath: process.env.SSO_POST_LOGIN_PATH || '/overview', // default; overridable per app
    stTtlSec:     parseInt(process.env.SSO_ST_TTL_SEC || '120', 10),
    cookieName:   process.env.SSO_COOKIE_NAME || 'fm_session',
    cookieSecure: String(process.env.SSO_COOKIE_SECURE || 'true').toLowerCase() !== 'false',
    maxHandshakeAgeSec: parseInt(process.env.SSO_MAX_HANDSHAKE_AGE_SEC || '300', 10), // ≤ 5 min
    clockToleranceSec: parseInt(process.env.SSO_CLOCK_TOLERANCE_SEC || '60', 10),     // ±60s skew
    // Per-app registry. Routes: POST /api/sso/<slug> + GET /api/sso/<slug>/land.
    apps: buildSsoApps(),
  },
  // Embassy SSO handshake landing (POST /api/sso/embassy + GET .../land).
  // publicOrigin is the browser-facing FMS origin (SPA + API same origin behind
  // nginx). In local dev set FMS_PUBLIC_ORIGIN=http://localhost:5173 and
  // SSO_COOKIE_SECURE=false (Secure cookies won't set over plain http).
  sso: {
    publicOrigin: process.env.FMS_PUBLIC_ORIGIN || 'https://fmsdev.onmobilise.com',
    postLoginPath: process.env.SSO_POST_LOGIN_PATH || '/overview', // default; overridable per app
    stTtlSec:     parseInt(process.env.SSO_ST_TTL_SEC || '120', 10),
    cookieName:   process.env.SSO_COOKIE_NAME || 'fm_session',
    cookieSecure: String(process.env.SSO_COOKIE_SECURE || 'true').toLowerCase() !== 'false',
    maxHandshakeAgeSec: parseInt(process.env.SSO_MAX_HANDSHAKE_AGE_SEC || '300', 10), // ≤ 5 min
    clockToleranceSec: parseInt(process.env.SSO_CLOCK_TOLERANCE_SEC || '60', 10),     // ±60s skew
    // Per-app registry. Routes: POST /api/sso/<slug> + GET /api/sso/<slug>/land.
    apps: buildSsoApps(),
  },
  uploads: {
    dir: process.env.UPLOAD_DIR || './uploads',
    maxBytes: (parseInt(process.env.MAX_UPLOAD_MB || '10', 10)) * 1024 * 1024,
  },
  // QR / arrival check-in window (docs/10_qr_checkin.md). Flat per-tenant
  // constants until the per-facility grace-config feature (M3) lands.
  checkin: {
    opensMin: parseInt(process.env.CHECKIN_OPENS_MIN || '15', 10), // how early you can check in
    graceMin: parseInt(process.env.CHECKIN_GRACE_MIN || '30', 10), // how late before it's a no-show
  },
  // Embassy pantry bridge (separate Node service that aggregates pantry
  // data from the external IFMS/Embassy MySQL). Only tenants listed in the
  // mapping proxy to the bridge; all others keep using FM's own pantry
  // tables. See embassy-pantry-bridge/README.md.
  //
  // EMBASSY_TENANT_MAP format: "<fm_tenant_id>:<embassy_pc_id>,..."
  //   e.g. "6:7"  →  FM tenant 6 is served by Embassy pc_id 7.
  //   e.g. "6:7,12:3"  →  two tenants mapped.
  // Empty / unset → bridge disabled, no tenant uses it.
  bridge: {
    pantryUrl:      process.env.PANTRY_BRIDGE_URL      || '',
    pantrySecret:   process.env.PANTRY_BRIDGE_SECRET   || '',
    pantryTimeoutMs: parseInt(process.env.PANTRY_BRIDGE_TIMEOUT_MS || '6000', 10),
    tenantMap:      parseTenantMap(process.env.EMBASSY_TENANT_MAP || ''),
  },
  mail: {
    host: process.env.SMTP_HOST || '',
    port: parseInt(process.env.SMTP_PORT || '587', 10),
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
    secure: String(process.env.SMTP_SECURE || 'false').toLowerCase() === 'true',
    // Defaults to TRUE (Node rejects self-signed certs). Set
    // SMTP_REJECT_UNAUTHORIZED=false in .env when targeting a server with a
    // self-signed / private-CA cert (typical for internal company SMTP).
    rejectUnauthorized:
      String(process.env.SMTP_REJECT_UNAUTHORIZED || 'true').toLowerCase() !== 'false',
    from: process.env.MAIL_FROM || 'no-reply@example.com',
    publicUrl: process.env.APP_PUBLIC_URL || 'http://localhost:5173',
    resetTtlMin: parseInt(process.env.PASSWORD_RESET_TTL_MIN || '1440', 10),
  },
};

module.exports = config;
