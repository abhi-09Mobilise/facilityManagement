// Embassy SSO — verify an Embassy-issued JWT so it can be exchanged for an FMS
// token at POST /api/auth/sso/embassy.
//
// Embassy signs its session tokens (Laravel tymon/jwt-auth, HS256) with its own
// secret. We verify with the SAME secret, provided here as EMBASSY_SHARED_SECRET
// (config.embassy.sharedSecret) — kept SEPARATE from FMS's own JWT_SECRET so
// adopting Embassy SSO never changes how FMS signs/verifies its own tokens.
//
// We intentionally do NOT enforce iss/aud: an Embassy token's `iss` is Embassy's
// own URL and it carries no `aud`, so those add nothing. The signature + expiry
// prove authenticity; the only identity claim we need is `sub` (the Embassy user
// id), which the exchange maps to users.external_id.
//
// Treat the secret like a password — never log it, rotate periodically.

const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const config = require('../config');

class EmbassySsoError extends Error {
  constructor(code, msg, httpStatus) {
    super(msg);
    this.name = 'EmbassySsoError';
    this.code = code;
    this.httpStatus = httpStatus || 401;
  }
}

/**
 * Verify an Embassy-issued handoff/session JWT. Returns the decoded payload on
 * success, or throws EmbassySsoError (wrong signature, expired, missing sub…).
 */
function verifyEmbassyToken(token) {
  if (!token || typeof token !== 'string') {
    throw new EmbassySsoError('EMBASSY_SSO_NO_TOKEN', 'token is required', 400);
  }

  const secret = config.embassy.sharedSecret;
  if (!secret) {
    throw new EmbassySsoError(
      'EMBASSY_SSO_NO_SECRET',
      'EMBASSY_SHARED_SECRET is not configured on this server.',
      500,
    );
  }
  console.log("EMBASSY SHARED :", secret);
  let decoded;
  try {
    decoded = jwt.verify(token, secret, {
      algorithms: ['HS256'],
      clockTolerance: config.embassy.clockToleranceSec,
    });
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      throw new EmbassySsoError('EMBASSY_SSO_EXPIRED', 'Embassy token has expired', 401);
    }
    if (err.name === 'NotBeforeError') {
      throw new EmbassySsoError('EMBASSY_SSO_NOT_YET_VALID', 'Embassy token is not yet valid', 401);
    }
    // JsonWebTokenError (bad signature, malformed, etc.)
    throw new EmbassySsoError('EMBASSY_SSO_INVALID', `Invalid Embassy token: ${err.message}`, 401);
  }

  // `sub` (Embassy user id) is the identifier we map to users.external_id.
  if (decoded.sub == null || String(decoded.sub).trim() === '') {
    throw new EmbassySsoError('EMBASSY_SSO_NO_SUB', 'Embassy token is missing the sub claim', 401);
  }

  return decoded;
}

// ===== Handshake flow (POST /api/sso/embassy) =====

/**
 * Verify the server-to-server handshake JWT Embassy POSTs in the Authorization
 * header. Stricter than verifyEmbassyToken: enforces iss + aud + a short max
 * age (≤ 5 min) and requires an `email` claim (the identity FMS resolves on).
 * Returns { email, sub, jti } or throws EmbassySsoError.
 */
function verifyEmbassyHandshake(token) {
  if (!token || typeof token !== 'string') {
    throw new EmbassySsoError('EMBASSY_SSO_NO_TOKEN', 'Authorization bearer token is required', 401);
  }
  const secret = config.embassy.sharedSecret;
  if (!secret) {
    throw new EmbassySsoError('EMBASSY_SSO_NO_SECRET', 'EMBASSY_SHARED_SECRET is not configured.', 500);
  }
  let d;
  try {
    d = jwt.verify(token, secret, {
      algorithms: ['HS256'],
      issuer: config.embassy.issuer,
      audience: config.embassy.audience,
      maxAge: config.sso.maxHandshakeAgeSec,       // reject tokens older than ~5 min
      clockTolerance: config.embassy.clockToleranceSec, // ±60s skew
    });
  } catch (err) {
    if (err.name === 'TokenExpiredError') throw new EmbassySsoError('EMBASSY_SSO_EXPIRED', 'Handshake token has expired', 401);
    if (err.name === 'NotBeforeError') throw new EmbassySsoError('EMBASSY_SSO_NOT_YET_VALID', 'Handshake token not yet valid', 401);
    throw new EmbassySsoError('EMBASSY_SSO_INVALID', `Invalid handshake token: ${err.message}`, 401);
  }
  const email = d.email ? String(d.email).toLowerCase().trim() : '';
  if (!email) throw new EmbassySsoError('EMBASSY_SSO_NO_EMAIL', 'Handshake token missing email claim', 401);
  return { email, sub: d.sub != null ? String(d.sub) : null, jti: d.jti || null };
}

/**
 * Mint the short-lived, single-use st_token FMS hands back to Embassy. Signed
 * with FMS's OWN secret (opaque to Embassy); carries the resolved FMS user id.
 */
function mintStToken({ uid, email, app }) {
  const jti = crypto.randomUUID();
  const token = jwt.sign(
    { purpose: 'sso_st', uid, email, app, jti },
    config.jwt.secret,
    { algorithm: 'HS256', expiresIn: config.sso.stTtlSec },
  );
  return { token, jti };
}

/**
 * Generic handshake verifier for ANY registered SSO app (config.sso.apps[slug]).
 * Verifies the JWT with that app's alg + secret/publicKey + issuer + audience +
 * short max age, and returns { identity, resolveBy } where identity is the value
 * of the app's configured claim (email → lowercased, else as-is).
 */
function verifyAppHandshake(token, app) {
  if (!token || typeof token !== 'string') {
    throw new EmbassySsoError('SSO_NO_TOKEN', 'Authorization bearer token is required', 401);
  }
  const key = app.alg === 'RS256' ? app.publicKey : app.secret;
  if (!key) {
    throw new EmbassySsoError('SSO_NO_KEY', 'SSO app credential is not configured', 500);
  }
  let d;
  try {
    d = jwt.verify(token, key, {
      algorithms: [app.alg],
      issuer: app.issuer,
      audience: app.audience,
      maxAge: config.sso.maxHandshakeAgeSec,
      clockTolerance: config.sso.clockToleranceSec,
    });
  } catch (err) {
    if (err.name === 'TokenExpiredError') throw new EmbassySsoError('SSO_EXPIRED', 'Handshake token has expired', 401);
    if (err.name === 'NotBeforeError') throw new EmbassySsoError('SSO_NOT_YET_VALID', 'Handshake token not yet valid', 401);
    throw new EmbassySsoError('SSO_INVALID', `Invalid handshake token: ${err.message}`, 401);
  }
  const claim = app.identityClaim || 'email';
  const raw = d[claim] != null ? String(d[claim]).trim() : '';
  if (!raw) throw new EmbassySsoError('SSO_NO_IDENTITY', `Handshake token missing ${claim} claim`, 401);
  return { identity: claim === 'email' ? raw.toLowerCase() : raw, resolveBy: app.resolveBy || 'email' };
}

/** Verify an st_token at the landing. Throws EmbassySsoError on any problem. */
function verifyStToken(st) {
  if (!st || typeof st !== 'string') throw new EmbassySsoError('EMBASSY_ST_NO_TOKEN', 'st token is required', 401);
  let d;
  try {
    d = jwt.verify(st, config.jwt.secret, { algorithms: ['HS256'] });
  } catch (err) {
    throw new EmbassySsoError(err.name === 'TokenExpiredError' ? 'EMBASSY_ST_EXPIRED' : 'EMBASSY_ST_INVALID', 'st token invalid or expired', 401);
  }
  if (d.purpose !== 'sso_st' || !d.jti || d.uid == null) {
    throw new EmbassySsoError('EMBASSY_ST_MALFORMED', 'st token is not a valid SSO ticket', 401);
  }
  return d;
}

module.exports = {
  verifyEmbassyToken,
  verifyEmbassyHandshake,
  verifyAppHandshake,
  mintStToken,
  verifyStToken,
  EmbassySsoError,
};
