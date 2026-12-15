// SSO endpoints (mounted at /api/sso). Per-app, driven by config.sso.apps:
//   POST /api/sso/:app       — server-to-server handshake  (e.g. /api/sso/embassy)
//   GET  /api/sso/:app/land  — browser landing ?token=…    (e.g. /api/sso/embassy/land)
// Add a new app via SSO_APP_IDS + SSO_<APP>_* env; no code change.
//
// Both rate-limited. No authRequired — these ARE the sign-in.

const router = require('express').Router();
const rateLimit = require('express-rate-limit');
const ssoCtrl = require('./sso.controller');

const ssoLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { status: false, msg: 'Too many SSO requests. Please try again shortly.' },
});

router.post('/:app',          ssoLimiter, ssoCtrl.handshake);
router.post('/:app/validate', ssoLimiter, ssoCtrl.validate); // SPA posts the st_token here
router.get('/:app/land',      ssoLimiter, ssoCtrl.land);     // cookie alternative

module.exports = router;
