// F03 - public portal router. NOT mounted behind authRequired.
//
// Routes:
//   GET /public/t/:slug
//   GET /public/t/:slug/sites
//   GET /public/t/:slug/sites/:siteId/facilities
//   GET /public/t/:slug/facilities/:id
//
// Lightweight rate-limit: 120 requests / minute / IP. We don't pull in
// express-rate-limit to avoid an extra dep - a tiny in-memory bucket is
// enough for early traffic. Replace with a real limiter when needed.

const router = require('express').Router();
const ctrl = require('./public.controller');

const buckets = new Map(); // ip -> { count, resetAt }
const WINDOW_MS = 60 * 1000;
const LIMIT = 120;

router.use(function rateLimit(req, res, next) {
  const ip = req.ip || (req.connection && req.connection.remoteAddress) || 'unknown';
  const now = Date.now();
  const b = buckets.get(ip);
  if (!b || b.resetAt < now) {
    buckets.set(ip, { count: 1, resetAt: now + WINDOW_MS });
    return next();
  }
  b.count += 1;
  if (b.count > LIMIT) {
    res.set('Retry-After', String(Math.ceil((b.resetAt - now) / 1000)));
    return res.status(429).json({ status: false, msg: 'Too many requests' });
  }
  next();
});

router.get('/t/:slug',                                       ctrl.landing);
router.get('/t/:slug/sites',                                 ctrl.sites);
router.get('/t/:slug/sites/:siteId/facilities',              ctrl.siteFacilities);
router.get('/t/:slug/facilities/:id',                        ctrl.facility);

// M15 - QR arrival check-in / check-out. Public (code is the proof); the rate
// limiter above makes guessing the ~1e12 code space useless.
router.post('/checkin',                                      ctrl.checkin);
router.post('/checkout',                                     ctrl.checkout);

// Email-driven feedback flow. Token in the URL is a signed payload that
// identifies the booking + user (see utils/ratingToken.js). Rate limiter
// above makes brute-forcing the signature impractical.
router.get('/ratings/:token',                                ctrl.ratingBooking);
router.get('/ratings/:token/tags',                           ctrl.ratingTags);
router.post('/ratings/:token',                               ctrl.submitRating);

// doc 11 - Kiosk booking (pick tenant -> organisation -> facility; identify by
// email/emp-id; booking reuses the authed engine). Rate-limited by the bucket
// above. tenant_id / org_id are plain params (no token).
router.get('/kiosk/tenants',                                 ctrl.kioskTenants);
router.get('/kiosk/organisations',                           ctrl.kioskOrganisations);
router.get('/kiosk/sites',                                   ctrl.kioskSites);
router.get('/kiosk/facilities',                              ctrl.kioskFacilities);
router.get('/kiosk/facilities/:id',                          ctrl.kioskFacilityDetail);
router.get('/kiosk/facilities/:id/day',                      ctrl.kioskDay);
router.get('/kiosk/facilities/:id/check',                    ctrl.kioskCheck);
router.post('/kiosk/identify',                               ctrl.kioskIdentify);
router.post('/kiosk/book',                                   ctrl.kioskBook);

module.exports = router;
