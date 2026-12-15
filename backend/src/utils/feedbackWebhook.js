// FM -> Embassy feedback webhook.
//
// Every facility rating is pushed to Embassy as-is (stars, comment, tags, who,
// where, and the pantry orders placed during that booking). Embassy decides
// how it lands in its Feedback Management. Contract: docs/fms-feedback-webhook.md.
//
//   notify(ratingId)   fire-and-forget after a rating is saved (never blocks
//                      the user's response, never throws)
//   send(ratingId)     one delivery attempt; records the outcome on the row
//   sweepOnce()        resend rows that are unsynced / stale / failed
//                      (jobs/feedbackSyncer.js + POST /api/cron/sync-feedback)
//
// Scope: ONLY feedback given by Embassy users is sent — users the Embassy
// sync created (users.external_id = Embassy user id). Ratings from any other
// tenant / user never leave FM (isEmbassyUser / the sweeper's JOIN below).
//
// Delivery state lives on facility_ratings (migration 059). FM's own
// dashboard never depends on this: a failed push only means Embassy is behind.

const { query, execute } = require('../db/pool');
const embassy = require('./embassyClient');
const { parseTagsJson } = require('./ratingTags');

const MAX_ATTEMPTS = 20;   // give up on a row after this many failures (until it changes)
const SWEEP_BATCH = 25;

const num = (v) => (v == null ? null : Number(v));
// Embassy ids are only meaningful for rows the Embassy sync created.
const embassyRef = (system, ref) => (system === 'embassy' && ref != null ? Number(ref) : null);

async function loadRating(ratingId) {
  const rows = await query(
    'SELECT r.id, r.stars, r.comment, r.tags, r.created_at, r.updated_at, r.embassy_synced_at, ' +
    '       r.tenant_id, t.name AS tenant_name, ' +
    '       u.id AS user_id, u.external_id, u.name AS user_name, u.lname AS user_lname, u.email AS user_email, ' +
    '       b.id AS booking_id, b.title AS booking_title, b.start_at, b.end_at, b.checked_in_at, b.checked_out_at, ' +
    '       f.id AS facility_id, f.name AS facility_name, f.type AS facility_type, ' +
    '       s.id AS site_id, s.name AS site_name, s.source_system AS site_src, s.source_ref AS site_ref, ' +
    '       bu.id AS building_id, bu.name AS building_name, bu.source_system AS building_src, bu.source_ref AS building_ref, ' +
    '       fl.id AS floor_id, fl.name AS floor_name, fl.source_system AS floor_src, fl.source_ref AS floor_ref ' +
    '  FROM `facility_ratings` r ' +
    '  INNER JOIN `bookings`   b  ON b.id  = r.booking_id ' +
    '  INNER JOIN `facilities` f  ON f.id  = r.facility_id ' +
    '  LEFT  JOIN `users`      u  ON u.id  = r.user_id ' +
    '  LEFT  JOIN `tenants`    t  ON t.id  = r.tenant_id ' +
    '  LEFT  JOIN `sites`      s  ON s.id  = f.site_id ' +
    '  LEFT  JOIN `floors`     fl ON fl.id = f.floor_id ' +
    '  LEFT  JOIN `buildings`  bu ON bu.id = fl.building_id ' +
    ' WHERE r.id = ? LIMIT 1',
    [ratingId]
  );
  return rows[0] || null;
}

// Pantry orders placed during the rated booking (pantry_orders.booking_id, 058).
async function loadPantryOrders(bookingId) {
  const orders = await query(
    'SELECT o.id, o.status, o.external_ref, o.ordered_at, o.delivered_at, o.location_name, o.location_source_ref, ' +
    '       p.name AS pantry_name, p.source_ref AS pantry_ref ' +
    '  FROM `pantry_orders` o LEFT JOIN `pantries` p ON p.id = o.pantry_id ' +
    ' WHERE o.booking_id = ? ORDER BY o.id',
    [bookingId]
  );
  if (orders.length === 0) return [];
  const items = await query(
    'SELECT order_id, item_name, quantity, source_ref FROM `pantry_order_items` ' +
    ' WHERE order_id IN (' + orders.map(() => '?').join(',') + ') ORDER BY id',
    orders.map((o) => o.id)
  );
  const byOrder = new Map();
  for (const it of items) {
    if (!byOrder.has(it.order_id)) byOrder.set(it.order_id, []);
    byOrder.get(it.order_id).push({ embassy_item_id: num(it.source_ref), name: it.item_name, qty: Number(it.quantity) });
  }
  return orders.map((o) => ({
    fms_order_id: o.id,
    embassy_order_id: num(o.external_ref),
    status: o.status,
    pantry_name: o.pantry_name,
    pantry_room_id: num(o.pantry_ref),
    delivery_room_id: num(o.location_source_ref),
    delivery_room_name: o.location_name,
    ordered_at: o.ordered_at,
    delivered_at: o.delivered_at,
    items: byOrder.get(o.id) || [],
  }));
}

function epoch(dt) {
  const t = dt ? new Date(String(dt).replace(' ', 'T')).getTime() : NaN;
  return Number.isFinite(t) ? Math.floor(t / 1000) : Math.floor(Date.now() / 1000);
}

/** Build the webhook body for one rating (null when the rating does not exist). */
async function buildPayload(ratingId) {
  const r = await loadRating(ratingId);
  if (!r) return null;
  const ext = String(r.external_id || '').trim();
  return {
    event_id: 'fb-' + r.id + '-' + epoch(r.updated_at),
    event: r.embassy_synced_at ? 'feedback.updated' : 'feedback.created',
    sent_at: new Date().toISOString(),
    tenant: { id: r.tenant_id, name: r.tenant_name || null },
    rating: {
      id: r.id, stars: Number(r.stars), comment: r.comment || null, tags: parseTagsJson(r.tags),
      created_at: r.created_at, updated_at: r.updated_at,
    },
    user: {
      fms_id: r.user_id,
      embassy_user_id: /^\d+$/.test(ext) ? Number(ext) : null,
      name: [r.user_name, r.user_lname].filter(Boolean).join(' ') || null,
      email: r.user_email || null,
    },
    booking: {
      id: r.booking_id, title: r.booking_title || null, start_at: r.start_at, end_at: r.end_at,
      checked_in_at: r.checked_in_at || null, checked_out_at: r.checked_out_at || null,
      facility: { id: r.facility_id, name: r.facility_name, type: r.facility_type },
    },
    location: {
      site_name: r.site_name || null, building_name: r.building_name || null, floor_name: r.floor_name || null,
      embassy_block_id: embassyRef(r.site_src, r.site_ref),
      embassy_building_id: embassyRef(r.building_src, r.building_ref),
      embassy_floor_id: embassyRef(r.floor_src, r.floor_ref),
    },
    pantry_orders: await loadPantryOrders(r.booking_id),
  };
}

// SQL fragment: users.external_id is a plain number only for Embassy-synced
// users (other sources use prefixed ids such as "sodexo:12").
const EMBASSY_USER_SQL = "u.external_id REGEXP '^[0-9]+$'";

/**
 * One delivery attempt. Returns { outcome: 'sent'|'skipped'|'not_embassy'|'failed', error? }.
 *   skipped     - Embassy API not configured on this server (nothing recorded)
 *   not_embassy - the rating is not from an Embassy user: never sent, nothing recorded
 */
async function send(ratingId) {
  if (!embassy.isConfigured()) return { outcome: 'skipped' };
  const payload = await buildPayload(ratingId);
  if (!payload) return { outcome: 'failed', error: 'rating not found' };
  if (payload.user.embassy_user_id == null) return { outcome: 'not_embassy' };
  try {
    await embassy.postJson('/fms/feedback', payload);
    await execute(
      'UPDATE `facility_ratings` SET embassy_synced_at = NOW(), embassy_sync_error = NULL, embassy_sync_attempts = 0, ' +
      '       updated_at = updated_at WHERE id = ?',
      [ratingId]
    );
    console.log('[feedback-webhook] rating ' + ratingId + ' -> embassy (' + payload.event + ')');
    return { outcome: 'sent' };
  } catch (err) {
    const reason = String((err && err.message) || 'send failed').slice(0, 255);
    await execute(
      'UPDATE `facility_ratings` SET embassy_sync_error = ?, embassy_sync_attempts = embassy_sync_attempts + 1, ' +
      '       updated_at = updated_at WHERE id = ?',
      [reason, ratingId]
    );
    console.warn('[feedback-webhook] rating ' + ratingId + ' failed: ' + reason);
    return { outcome: 'failed', error: reason };
  }
}

/** Fire-and-forget: used right after a rating is saved. Never throws. */
function notify(ratingId) {
  setImmediate(function () {
    send(ratingId).catch(function (err) {
      console.warn('[feedback-webhook] notify error for rating ' + ratingId + ': ' + (err && err.message));
    });
  });
}

/**
 * Resend ratings Embassy does not have the current version of: never synced,
 * changed since the last sync, or failed (under the attempt cap).
 */
async function sweepOnce(limit) {
  if (!embassy.isConfigured()) return { skipped: true, reason: 'EMBASSY_API_URL not configured' };
  const batch = Math.min(Math.max(Number(limit) || SWEEP_BATCH, 1), 200);
  const rows = await query(
    'SELECT r.id FROM `facility_ratings` r ' +
    '  INNER JOIN `users` u ON u.id = r.user_id AND ' + EMBASSY_USER_SQL + ' ' +
    ' WHERE (r.embassy_synced_at IS NULL OR r.embassy_synced_at < r.updated_at) AND r.embassy_sync_attempts < ? ' +
    ' ORDER BY r.updated_at ASC LIMIT ' + batch,
    [MAX_ATTEMPTS]
  );
  const result = { scanned: rows.length, sent: 0, failed: 0 };
  for (const row of rows) {
    const r = await send(row.id);
    if (r.outcome === 'sent') result.sent++; else result.failed++;
  }
  return result;
}

module.exports = { buildPayload, send, notify, sweepOnce, MAX_ATTEMPTS };
