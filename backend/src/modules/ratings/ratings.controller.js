// Facility feedback ratings — authenticated endpoints.
//
// Eligibility rules (enforced here AND surfaced in the Rate button on
// /my-bookings so users never see the button when they can't submit):
//   • Booking must belong to the caller (user_id match)
//   • Booking status must be 'completed'
//     (anything else means the person didn't actually use the facility)
//   • Booking's end_at must be in the past
//   • Only one rating per booking (UNIQUE KEY uq_rating_per_booking)
//     — subsequent calls return the existing row (idempotent for the UI)
//
// Payload: { booking_id, stars (1-5), comment?, tags? }
//   tags is an array of strings — stored as JSON. The UI uses a predefined
//   checkbox list; backend doesn't validate the string values so new tags
//   can be added client-side without a backend change.

const { query } = require('../../db/pool');
const { ok, fail, created } = require('../../utils/response');
const asyncHandler = require('../../utils/asyncHandler');
const { intOrNull } = require('../../utils/tenantScope');
const { scopeOrgWhere } = require('../../utils/orgScope');
const { scopeCustomerWhere } = require('../../utils/customerScope');
const ratingTags = require('../../utils/ratingTags');
const feedbackWebhook = require('../../utils/feedbackWebhook');

// GET /api/ratings/tags?q=fo&limit=12
// Quick-tag suggestions for the rate form: the caller's tenant's own tags
// (with usage counts, most used first) plus the starter set. Empty q returns
// the top tags, used as the clickable chips. See utils/ratingTags.js.
exports.tags = asyncHandler(async function (req, res) {
  const tenantId = req.user.role === 'super_admin'
    ? intOrNull(req.query.tenant_id)
    : req.user.tenant_id;
  const list = await ratingTags.suggest(tenantId, String(req.query.q || ''), req.query.limit);
  return ok(res, list);
});

// GET /api/ratings
// Admin feedback inbox — every facility rating the caller is allowed to see,
// newest first, with the facility / site / reviewer joined in, plus an
// aggregate summary (average + star distribution) over the WHOLE filtered
// set (not just the current page) so the header stays meaningful as you page.
//
// Scoping mirrors the masters lists (blocks.controller.js):
//   • super_admin           → all tenants; optional ?tenant_id to narrow
//   • tenant_admin & below  → forced to their own tenant
//   • ?organisation_id / ?customer_id narrow further; org_admin and
//     customer_admin are hard-scoped by the scope helpers regardless of query
// Extra filters: ?site_id, ?facility_id, ?stars (1-5), ?q (facility / reviewer
// name / comment), ?page, ?limit.
exports.list = asyncHandler(async function (req, res) {
  const limit  = Math.max(1, Math.min(200, parseInt(req.query.limit || '20', 10)));
  const page   = Math.max(1, parseInt(req.query.page || '1', 10));
  const offset = (page - 1) * limit;

  const where = [];
  const params = [];

  // Tenant boundary — the security scope. super_admin may cross tenants.
  if (req.user.role === 'super_admin') {
    const tid = intOrNull(req.query.tenant_id);
    if (tid !== null) { where.push('r.tenant_id = ?'); params.push(tid); }
  } else {
    where.push('r.tenant_id = ?');
    params.push(req.user.tenant_id);
  }

  // Org + customer narrowing (forced from JWT for org_admin / customer_admin).
  const orgScope = scopeOrgWhere(req, 's.organisation_id');
  if (orgScope.sql) { where.push(orgScope.sql.replace(/^\s*AND\s+/, '')); params.push(...orgScope.params); }
  const custScope = scopeCustomerWhere(req, 's.customer_id');
  if (custScope.sql) { where.push(custScope.sql.replace(/^\s*AND\s+/, '')); params.push(...custScope.params); }

  const siteId = intOrNull(req.query.site_id);
  if (siteId !== null) { where.push('f.site_id = ?'); params.push(siteId); }

  const facilityId = intOrNull(req.query.facility_id);
  if (facilityId !== null) { where.push('r.facility_id = ?'); params.push(facilityId); }

  const stars = intOrNull(req.query.stars);
  if (stars !== null && stars >= 1 && stars <= 5) { where.push('r.stars = ?'); params.push(stars); }

  const qRaw = String(req.query.q || '').trim();
  if (qRaw) {
    const like = '%' + qRaw.replace(/[%_]/g, '\\$&') + '%';
    where.push('(r.comment LIKE ? OR f.name LIKE ? OR u.name LIKE ? OR u.lname LIKE ? OR u.username LIKE ?)');
    params.push(like, like, like, like, like);
  }

  const whereSql = where.length ? ('WHERE ' + where.join(' AND ')) : '';
  // sites is LEFT-joined so a rating still lists even if its facility's site
  // row is missing; the tenant filter on r.tenant_id remains the hard boundary.
  const fromSql =
    '  FROM `facility_ratings` r ' +
    '  INNER JOIN `facilities` f ON f.id = r.facility_id ' +
    '  LEFT JOIN  `sites`      s ON s.id = f.site_id ' +
    '  INNER JOIN `users`      u ON u.id = r.user_id ';

  const total = (await query('SELECT COUNT(*) AS cnt ' + fromSql + whereSql, params))[0].cnt;

  const rows = await query(
    'SELECT r.id, r.booking_id, r.facility_id, r.stars, r.comment, r.tags, ' +
    '       r.created_at, r.updated_at, ' +
    '       r.embassy_synced_at, r.embassy_sync_error, r.embassy_sync_attempts, ' +
    '       f.name AS facility_name, f.type AS facility_type, ' +
    '       s.name AS site_name, ' +
    "       TRIM(CONCAT_WS(' ', u.name, u.lname)) AS reviewer_name, u.username AS reviewer_username " +
    fromSql + whereSql +
    ` ORDER BY r.created_at DESC LIMIT ${limit} OFFSET ${offset}`,
    params
  );

  // Aggregate over the full filtered set (page-independent) for the header.
  const distRows = await query(
    'SELECT r.stars, COUNT(*) AS cnt ' + fromSql + whereSql + ' GROUP BY r.stars',
    params
  );
  const counts = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  let sum = 0, cnt = 0;
  for (const d of distRows) {
    const st = Number(d.stars);
    const c = Number(d.cnt);
    if (counts[st] !== undefined) counts[st] = c;
    sum += st * c;
    cnt += c;
  }
  const distribution = [5, 4, 3, 2, 1].map((st) => ({
    stars: st,
    count: counts[st],
    percent: cnt > 0 ? Math.round((counts[st] / cnt) * 100) : 0,
  }));

  return ok(res, {
    data: rows.map((r) => ({ ...r, tags: parseTags(r.tags) })),
    total,
    current_page: page,
    per_page: limit,
    summary: {
      average: cnt > 0 ? Number((sum / cnt).toFixed(1)) : 0,
      count: cnt,
      distribution,
    },
  });
});

// GET /api/ratings/mine/:bookingId
// Returns the caller's existing rating for the booking (if any). The
// /my-bookings page uses this to decide whether to show "Rate" or
// "✓ Rated" on each row.
exports.mineForBooking = asyncHandler(async function (req, res) {
  const bookingId = parseInt(req.params.bookingId, 10);
  if (!Number.isFinite(bookingId) || bookingId <= 0) {
    return fail(res, 'Invalid booking id', 400);
  }

  // Ownership check — anything but the booker gets a 404-shaped empty.
  const bRows = await query(
    'SELECT id, user_id FROM `bookings` WHERE id = ? LIMIT 1',
    [bookingId]
  );
  if (bRows.length === 0 || bRows[0].user_id !== req.user.id) {
    return ok(res, { rating: null });
  }

  const rRows = await query(
    'SELECT id, stars, comment, tags, created_at ' +
    '  FROM `facility_ratings` WHERE booking_id = ? LIMIT 1',
    [bookingId]
  );
  if (rRows.length === 0) return ok(res, { rating: null });
  const r = rRows[0];
  return ok(res, {
    rating: {
      id: r.id,
      stars: r.stars,
      comment: r.comment || null,
      tags: parseTags(r.tags),
      created_at: r.created_at,
    },
  });
});

// POST /api/ratings
// Body: { booking_id, stars, comment?, tags? }
exports.create = asyncHandler(async function (req, res) {
  const b = req.body || {};
  const bookingId = parseInt(b.booking_id, 10);
  const stars = parseInt(b.stars, 10);

  if (!Number.isFinite(bookingId) || bookingId <= 0) {
    return fail(res, 'booking_id is required', 422);
  }
  if (!Number.isFinite(stars) || stars < 1 || stars > 5) {
    return fail(res, 'stars must be an integer between 1 and 5', 422);
  }

  // Load booking + verify eligibility.
  const bRows = await query(
    'SELECT id, user_id, facility_id, tenant_id, status, end_at ' +
    '  FROM `bookings` WHERE id = ? LIMIT 1',
    [bookingId]
  );
  if (bRows.length === 0) return fail(res, 'Booking not found', 404);
  const bk = bRows[0];
  if (bk.user_id !== req.user.id) {
    return fail(res, 'You can only rate your own bookings', 403);
  }
  if (bk.status !== 'completed') {
    return fail(res, 'Only completed bookings can be rated', 409);
  }
  // end_at check — belt-and-braces; a 'completed' booking should always
  // have an end_at in the past, but better to double-check than let
  // mis-sweeper'd rows slip through.
  if (bk.end_at && new Date(bk.end_at).getTime() > Date.now()) {
    return fail(res, 'Booking has not ended yet', 409);
  }

  const comment = (typeof b.comment === 'string' && b.comment.trim())
    ? b.comment.trim().slice(0, 2000)
    : null;
  // Free-form tags, de-duplicated against the tenant's existing spellings
  // (utils/ratingTags.js) so "Food Not Good" and "food not good" count as one.
  const tagsJson = ratingTags.tagsToJson(await ratingTags.sanitizeTags(b.tags, bk.tenant_id));

  // Upsert — allow a user to update their existing rating without an
  // explicit edit flow. ON DUPLICATE KEY mirrors the UNIQUE on booking_id.
  await query(
    'INSERT INTO `facility_ratings` ' +
    '  (booking_id, facility_id, tenant_id, user_id, stars, comment, tags) ' +
    ' VALUES (?, ?, ?, ?, ?, ?, ?) ' +
    'ON DUPLICATE KEY UPDATE stars = VALUES(stars), comment = VALUES(comment), tags = VALUES(tags)',
    [bookingId, bk.facility_id, bk.tenant_id, req.user.id, stars, comment, tagsJson]
  );

  const rRows = await query(
    'SELECT id, stars, comment, tags, created_at FROM `facility_ratings` WHERE booking_id = ? LIMIT 1',
    [bookingId]
  );
  const r = rRows[0];
  // Push to Embassy's Feedback Management in the background (never blocks
  // the user; jobs/feedbackSyncer.js retries anything that fails).
  feedbackWebhook.notify(r.id);
  return created(res, {
    rating: {
      id: r.id,
      booking_id: bookingId,
      stars: r.stars,
      comment: r.comment || null,
      tags: parseTags(r.tags),
      created_at: r.created_at,
    },
  });
});

// MySQL returns JSON columns as either a string (older drivers) or a
// parsed object (newer). Normalise to an array either way.
function parseTags(raw) {
  if (raw == null) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch { return []; }
  }
  return [];
}
