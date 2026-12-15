// Embassy SSO handoff — exchange an Embassy session JWT for an FMS JWT.
//
//   POST /api/auth/sso/embassy
//     body: { token }   (also accepts { handoff_token } or Authorization: Bearer <token>)
//     -> 200 { status:true,  data: { token: <FMS JWT>, user } }
//     -> 4xx { status:false, msg }
//
// Flow:
//   1. verifyEmbassyToken() — HS256 signature + expiry against EMBASSY_SHARED_SECRET
//   2. sub  ->  FMS user via users.external_id (populated by the employee sync)
//   3. gate — active + approved + live tenant/org (same checks as password login)
//   4. signToken() — mint a normal FMS JWT that the rest of the API already trusts
//
// The Embassy token is used ONLY here. Every other FMS endpoint keeps using the
// minted FMS JWT through the normal authRequired middleware — so this one
// exchange is the single place that trusts Embassy, and FMS's own JWT_SECRET
// stays independent of Embassy's secret.

const { query } = require('../../db/pool');
const { ok, fail } = require('../../utils/response');
const asyncHandler = require('../../utils/asyncHandler');
const config = require('../../config');

const { signToken } = require('../../middleware/auth');
const {
  verifyEmbassyToken, verifyAppHandshake, mintStToken, verifyStToken, EmbassySsoError,
} = require('../../middleware/embassySso');


// Resolve the Embassy user id (token `sub`) to an FMS user through external_id.
// Mirrors the SELECT auth.controller.login uses so signToken()/publicUser()
// receive the same fields.
async function loadUserByExternalId(externalId) {
  const rows = await query(
    'SELECT u.id, u.username, u.name, u.lname, u.email, u.role, ' +
    '       u.tenant_id, u.organisation_id, u.customer_id, u.department_id, ' +
    '       u.status, u.is_approved, ' +
    '       t.name AS tenant_name,       t.status AS tenant_status, ' +
    '       o.name AS organisation_name, o.status AS organisation_status ' +
    '  FROM `users` u ' +
    '  LEFT JOIN `tenants`       t ON t.id = u.tenant_id ' +
    '  LEFT JOIN `organisations` o ON o.id = u.organisation_id ' +
    ' WHERE u.external_id = ? AND u.trash = 0 ' +
    ' LIMIT 1',
    [String(externalId)],
  );
  return rows[0] || null;
}

function publicUser(u) {
  return {
    id: u.id,
    username: u.username,
    name: u.name,
    lname: u.lname,
    email: u.email,
    role: u.role,
    tenant_id: u.tenant_id,
    tenant_name: u.tenant_name || null,
    organisation_id: u.organisation_id || null,
    customer_id: u.customer_id || null,
    organisation_name: u.organisation_name || null,
    department_id: u.department_id || null,
  };
}

exports.exchange = asyncHandler(async function (req, res) {
  const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  const token = (req.body && (req.body.token || req.body.handoff_token)) || bearer || '';
console.log("TOKEN :" , token)
  let decoded;
  try {
    decoded = verifyEmbassyToken(token);
  } catch (err) {
    if (err instanceof EmbassySsoError) return fail(res, err.message, err.httpStatus);
    throw err;
  }

  // sub (Embassy user id) -> FMS user. Not auto-provisioning: the employee sync
  // must have created the FMS user (matching external_id) first; a stale Embassy
  // roster can't conjure FMS accounts.
  const user = await loadUserByExternalId(decoded.sub);
  if (!user) {
    return fail(res, 'User is not provisioned in FMS. Please contact your administrator.', 401);
  }

  // Same gating password login runs — a disabled FMS user can't slip in via SSO.
  if (user.status !== 1 || user.is_approved !== 1) {
    return fail(res, 'Account is inactive or not approved', 403);
  }
  if (user.role !== 'super_admin') {
    if (user.tenant_id && user.tenant_status !== 'active') {
      return fail(res, 'This tenant account is inactive. Contact your administrator.', 403);
    }
    if (user.organisation_id && Number(user.organisation_status) === 0) {
      return fail(res, 'Your organisation is inactive. Contact your administrator.', 403);
    }
  }

  // Mint the normal FMS JWT { sub:id, username, name, email, role, tenant_id,
  // organisation_id } from the real FMS row — same shape the login issues.
  const fmsToken = signToken(user);
  return ok(res, { token: fmsToken, user: publicUser(user) }, 'Embassy SSO login successful');
});

// ===========================================================================
//  Handshake flow
//    (A) POST /api/sso/embassy  — server-to-server, Authorization bearer (Embassy)
//    (B) GET  /api/sso/land     — UNIVERSAL browser landing, ?token=<st_token>
// ===========================================================================

const USER_COLS =
  'SELECT u.id, u.username, u.name, u.lname, u.email, u.role, ' +
  '       u.tenant_id, u.organisation_id, u.customer_id, u.department_id, ' +
  '       u.status, u.is_approved, ' +
  '       t.status AS tenant_status, o.status AS organisation_status ' +
  '  FROM `users` u ' +
  '  LEFT JOIN `tenants`       t ON t.id = u.tenant_id ' +
  '  LEFT JOIN `organisations` o ON o.id = u.organisation_id ';

async function loadUserByEmail(email) {
  const rows = await query(USER_COLS + ' WHERE u.email = ? AND u.trash = 0 LIMIT 1', [String(email).toLowerCase().trim()]);
  return rows[0] || null;
}
async function loadUserById(id) {
  const rows = await query(USER_COLS + ' WHERE u.id = ? AND u.trash = 0 LIMIT 1', [id]);
  return rows[0] || null;
}

// Same active/approved/live-tenant gating as password login. Returns a reason
// string when blocked (for the audit log) or null when the user may proceed.
function gateReason(u) {
  if (u.status !== 1 || u.is_approved !== 1) return 'inactive_or_unapproved';
  if (u.role !== 'super_admin') {
    if (u.tenant_id && u.tenant_status !== 'active') return 'tenant_inactive';
    if (u.organisation_id && Number(u.organisation_status) === 0) return 'organisation_inactive';
  }
  return null;
}

// Audit — structured, NEVER contains raw tokens.
function audit(ev) {
  try { console.log('[sso-audit] ' + JSON.stringify({ ts: new Date().toISOString(), source: 'embassy', ...ev })); } catch { /* noop */ }
}

// Single-use st_token store (jti -> expiry ms). In-memory is fine for a single
// process; for a multi-instance deploy back this with Redis/DB.
const usedSt = new Map();
let cullTimer = null;
function startCull() {
  if (cullTimer) return;
  cullTimer = setInterval(function () {
    const now = Date.now();
    for (const [jti, exp] of usedSt) if (exp <= now) usedSt.delete(jti);
  }, 60 * 1000);
  if (typeof cullTimer.unref === 'function') cullTimer.unref();
}
function stAlreadyUsed(jti) {
  const exp = usedSt.get(jti);
  if (!exp) return false;
  if (exp <= Date.now()) { usedSt.delete(jti); return false; }
  return true;
}
function markStUsed(jti, expEpochSec) {
  startCull();
  usedSt.set(jti, expEpochSec ? expEpochSec * 1000 : Date.now() + config.sso.stTtlSec * 1000);
}

// (A) POST /api/sso/:app — server-to-server handshake for any registered app.
// Verifies that app's JWT, resolves the FMS user, returns a single-use st_token
// (bound to the app) + the per-app browser landing URL.
exports.handshake = asyncHandler(async function (req, res) {
  const ip = req.ip;
  const slug = String(req.params.app || '').toLowerCase();
  const app = config.sso.apps[slug];
  if (!app || !app.enabled) {
    audit({ app: slug, ip, result: 'reject', reason: 'unknown_app' });
    return fail(res, 'Unknown SSO application', 404);
  }

  const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  let v;
  try {
    v = verifyAppHandshake(bearer, app);
  } catch (err) {
    audit({ app: slug, email: null, ip, result: 'reject', reason: (err && err.code) || 'verify_failed' });
    if (err instanceof EmbassySsoError) return fail(res, 'Unauthorized', 401);
    throw err;
  }

  const user = v.resolveBy === 'external_id'
    ? await loadUserByExternalId(v.identity)
    : await loadUserByEmail(v.identity);
  if (!user) {
    audit({ app: slug, email: v.identity, ip, result: 'reject', reason: 'user_not_provisioned' });
    return fail(res, 'Unauthorized', 401);
  }
  const blocked = gateReason(user);
  if (blocked) {
    audit({ app: slug, email: user.email, ip, result: 'reject', reason: blocked });
    return fail(res, 'Unauthorized', 401);
  }

  const { token: st } = mintStToken({ uid: user.id, email: user.email, app: slug });
  audit({ app: slug, email: user.email, ip, result: 'ok', reason: 'st_issued' });
  // redirect_url is the FRONTEND SPA page that consumes the token (the token is
  // "for the frontend"): it POSTs to /validate, stores the FMS token, lands on /overview.
  return ok(res, {
    st_token: st,
    redirect_url: config.sso.publicOrigin + '/sso/' + slug,
  });
});

// POST /api/sso/:app/validate — the SPA posts the st_token here. We validate it
// (single-use, app-bound), and return a normal FMS token + user for the browser
// to store (same shape as login). This is the "token is for the frontend" path;
// the cookie-setting GET /:app/land remains available as an alternative.
exports.validate = asyncHandler(async function (req, res) {
  const ip = req.ip;
  const slug = String(req.params.app || '').toLowerCase();
  const app = config.sso.apps[slug];
  if (!app) {
    audit({ app: slug, ip, result: 'reject', reason: 'unknown_app' });
    return fail(res, 'Unknown SSO application', 404);
  }

  const st = String((req.body && (req.body.token || req.body.st_token)) || '');
  let d;
  try {
    d = verifyStToken(st);
  } catch (err) {
    audit({ app: slug, ip, result: 'reject', reason: (err && err.code) || 'st_invalid' });
    return fail(res, 'Invalid or expired sign-in token', 401);
  }
  if (d.app && d.app !== slug) {
    audit({ app: slug, email: d.email || null, ip, result: 'reject', reason: 'app_mismatch' });
    return fail(res, 'Token not valid for this application', 401);
  }
  if (stAlreadyUsed(d.jti)) {
    audit({ app: slug, email: d.email || null, ip, result: 'reject', reason: 'st_replay' });
    return fail(res, 'Sign-in token already used', 401);
  }
  markStUsed(d.jti, d.exp);

  const user = await loadUserById(d.uid);
  if (!user || gateReason(user)) {
    audit({ app: slug, email: d.email || null, ip, result: 'reject', reason: 'user_gate' });
    return fail(res, 'Account is unavailable', 403);
  }

  const fmsToken = signToken(user);
  audit({ app: slug, email: user.email, ip, result: 'ok', reason: 'validated' });
  return ok(res, { token: fmsToken, user: publicUser(user) }, 'SSO sign-in successful');
});

// (B) GET /api/sso/:app/land — browser landing. Validates the single-use,
// app-bound st_token, sets the HttpOnly session cookie, redirects into the app.
exports.land = asyncHandler(async function (req, res) {
  const ip = req.ip;
  const slug = String(req.params.app || '').toLowerCase();
  const app = config.sso.apps[slug];
  const loginUrl = config.sso.publicOrigin + '/login?sso_error=1';
  if (!app) {
    audit({ app: slug, ip, result: 'reject', reason: 'unknown_app' });
    return res.redirect(302, loginUrl);
  }

  const st = String((req.query && req.query.token) || '');
  let d;
  try {
    d = verifyStToken(st);
  } catch (err) {
    audit({ app: slug, ip, result: 'reject', reason: (err && err.code) || 'st_invalid' });
    return res.redirect(302, loginUrl);
  }
  // Bind the ticket to the app it was issued for (no cross-app st reuse).
  if (d.app && d.app !== slug) {
    audit({ app: slug, email: d.email || null, ip, result: 'reject', reason: 'app_mismatch' });
    return res.redirect(302, loginUrl);
  }
  if (stAlreadyUsed(d.jti)) {
    audit({ app: slug, email: d.email || null, ip, result: 'reject', reason: 'st_replay' });
    return res.redirect(302, loginUrl);
  }
  markStUsed(d.jti, d.exp);

  const user = await loadUserById(d.uid);
  if (!user || gateReason(user)) {
    audit({ app: slug, email: d.email || null, ip, result: 'reject', reason: 'user_gate' });
    return res.redirect(302, loginUrl);
  }

  // Establish the FMS session: HttpOnly + Secure + SameSite=Lax cookie holding
  // the normal FMS JWT. authRequired accepts this cookie as well as Bearer.
  const fmsToken = signToken(user);
  res.cookie(config.sso.cookieName, fmsToken, {
    httpOnly: true,
    secure: config.sso.cookieSecure,
    sameSite: 'lax',
    maxAge: 12 * 60 * 60 * 1000,
    path: '/',
  });
  audit({ app: slug, email: user.email, ip, result: 'ok', reason: 'session_established' });
  return res.redirect(302, config.sso.publicOrigin + app.postLoginPath);
});
