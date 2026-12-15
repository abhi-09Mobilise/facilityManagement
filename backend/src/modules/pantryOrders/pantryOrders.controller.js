// Pantry orders placed FROM FM and fulfilled by Embassy.
//
// Flow (docs/embassy-pantry-webhook.md, docs/embassy-side-changes.md):
//   1. The user picks the room they are in. Rooms come from `pantry_locations`
//      (synced from Embassy's room -> pantry map), so picking a room also
//      picks the pantry that serves it.
//   2. They order from that pantry's synced menu (`pantry_menu_items`).
//   3. FM stores the order (status pending_sync) and forwards it to Embassy
//      (POST /api/fms/pantry/order). Success -> confirmed + Embassy's order id
//      in external_ref. Failure -> failed + sync_error, retryable from the UI.
//   4. Every later status change arrives on the webhook (webhooks module) and
//      updates the same row; the UI just re-reads it.
//   5. If the user has a booking running at order time, the order carries its
//      booking_id (058), so the booking's feedback can be traced to the pantry.
//
// Endpoints (mounted under /api/pantry-orders, all authRequired):
//   GET  /locations        rooms the caller can order to (+ their pantry)
//   GET  /menu?location_id current menu of the pantry serving that room
//   GET  /mine             the caller's orders, newest first (with items)
//   GET  /                 admin list for the tenant (with items)
//   POST /                 place an order
//   POST /:id/retry        re-send a failed order to Embassy (same reference)
//   GET  /:id              one order (owner or tenant admin)

const { query, execute, withTransaction } = require('../../db/pool');
const { ok, created, fail, notFound } = require('../../utils/response');
const asyncHandler = require('../../utils/asyncHandler');
const { intOrNull } = require('../../utils/tenantScope');
const embassy = require('../../utils/embassyClient');
const { fromEmbassyCode, TIMESTAMP_COLUMN } = require('./status');

const SRC = 'embassy';
const MAX_QTY = 50;        // same cap as Embassy's validator
const MAX_LINES = 20;

const isAdmin = (req) => ['super_admin', 'tenant_admin', 'org_admin', 'customer_admin'].includes(req.user.role);

// Tenant filter for list-type queries: admins see their tenant (super_admin:
// ?tenant_id= or everything), everyone else their own tenant.
function tenantFilter(req, column) {
  if (req.user.role === 'super_admin') {
    const tid = intOrNull(req.query.tenant_id);
    return tid ? { sql: ' AND ' + column + ' = ?', params: [tid] } : { sql: '', params: [] };
  }
  return { sql: ' AND ' + column + ' = ?', params: [req.user.tenant_id] };
}

// ---------------------------------------------------------------------------
// Reads: where can I order from, and what is on the menu
// ---------------------------------------------------------------------------

const LOCATION_SELECT =
  'SELECT pl.id, pl.tenant_id, pl.name, pl.is_wildcard, pl.source_ref, ' +
  '       pl.site_id, s.name AS site_name, pl.floor_id, fl.name AS floor_name, ' +
  '       p.id AS pantry_id, p.name AS pantry_name, p.source_ref AS pantry_source_ref, ' +
  '       pf.name AS pantry_floor_name ' +
  '  FROM `pantry_locations` pl ' +
  '  INNER JOIN `pantries` p ON p.id = pl.pantry_id ' +
  '  LEFT JOIN `sites`  s  ON s.id  = pl.site_id ' +
  '  LEFT JOIN `floors` fl ON fl.id = pl.floor_id ' +
  '  LEFT JOIN `floors` pf ON pf.id = p.floor_id ' +
  ' WHERE pl.status = 1 AND p.status = 1 AND p.trash = 0 ' +
  '   AND p.source_system = ? AND p.source_ref IS NOT NULL ';

function shapeLocation(r) {
  return {
    id: r.id,
    name: r.name,
    is_wildcard: Number(r.is_wildcard) ? 1 : 0,
    site_id: r.site_id, site_name: r.site_name,
    floor_id: r.floor_id, floor_name: r.floor_name,
    // Embassy room id of this location (null for the "every room" entry).
    source_ref: Number(r.is_wildcard) ? null : r.source_ref,
    pantry: { id: r.pantry_id, name: r.pantry_name, floor_name: r.pantry_floor_name },
  };
}

// GET /pantry-orders/locations
exports.locations = asyncHandler(async function (req, res) {
  const tf = tenantFilter(req, 'pl.tenant_id');
  const rows = await query(
    LOCATION_SELECT + tf.sql + ' ORDER BY s.name, fl.name, pl.is_wildcard, pl.name',
    [SRC, ...tf.params]
  );
  return ok(res, rows.map(shapeLocation));
});

// GET /pantry-orders/booking — the caller's approved booking running right now,
// with its facility and that facility's Embassy room id (061), so the pantry
// page can preselect the room the user is actually sitting in. null if none.
exports.currentBooking = asyncHandler(async function (req, res) {
  const rows = await query(
    'SELECT b.id, b.title, b.start_at, b.end_at, ' +
    '       f.id AS facility_id, f.name AS facility_name, f.source_ref AS facility_source_ref, ' +
    '       f.site_id, s.name AS site_name, f.floor_id, fl.name AS floor_name ' +
    '  FROM `bookings` b ' +
    '  INNER JOIN `facilities` f ON f.id = b.facility_id ' +
    '  LEFT JOIN `sites`  s  ON s.id  = f.site_id ' +
    '  LEFT JOIN `floors` fl ON fl.id = f.floor_id ' +
    " WHERE b.user_id = ? AND b.trash = 0 AND b.status = 'approved' " +
    '   AND b.start_at <= NOW() AND b.end_at >= NOW() ' +
    ' ORDER BY b.start_at DESC, b.id DESC LIMIT 1',
    [req.user.id]
  );
  if (rows.length === 0) return ok(res, null);
  const r = rows[0];
  return ok(res, {
    id: r.id, title: r.title, start_at: r.start_at, end_at: r.end_at,
    facility: {
      id: r.facility_id, name: r.facility_name,
      source_ref: r.facility_source_ref == null ? null : Number(r.facility_source_ref),
      site_id: r.site_id, site_name: r.site_name, floor_id: r.floor_id, floor_name: r.floor_name,
    },
  });
});

// Load one orderable location (+ its pantry) and check the caller may use it.
async function loadLocation(req, locationId) {
  const rows = await query(LOCATION_SELECT + ' AND pl.id = ? LIMIT 1', [SRC, locationId]);
  if (rows.length === 0) return null;
  if (req.user.role !== 'super_admin' && rows[0].tenant_id !== req.user.tenant_id) return null;
  return rows[0];
}

async function menuOf(pantryId) {
  return query(
    'SELECT id, name, is_paid, price, meal_time_id ' +
    '  FROM `pantry_menu_items` WHERE pantry_id = ? AND status = 1 ORDER BY name',
    [pantryId]
  );
}

// GET /pantry-orders/menu?location_id=
exports.menu = asyncHandler(async function (req, res) {
  const locationId = intOrNull(req.query.location_id);
  if (!locationId) return fail(res, 'location_id is required', 422);
  const loc = await loadLocation(req, locationId);
  if (!loc) return notFound(res, 'Location not found or not served by a pantry');
  const items = await menuOf(loc.pantry_id);
  return ok(res, { location: shapeLocation(loc), items });
});

// ---------------------------------------------------------------------------
// Orders: read back
// ---------------------------------------------------------------------------

const ORDER_SELECT =
  'SELECT o.id, o.tenant_id, o.user_id, u.name AS user_name, u.lname AS user_lname, u.email AS user_email, ' +
  '       o.pantry_id, p.name AS pantry_name, o.site_id, s.name AS site_name, o.floor_id, fl.name AS floor_name, ' +
  '       o.location_name, o.location_source_ref, o.status, o.source_system, o.external_ref, ' +
  '       o.ordered_at, o.confirmed_at, o.accepted_at, o.dispatched_at, o.delivered_at, o.cancelled_at, ' +
  '       o.last_event_at, o.rating, o.sync_error, o.notes, ' +
  '       o.booking_id, b.title AS booking_title, b.start_at AS booking_start_at, b.end_at AS booking_end_at, ' +
  '       bf.name AS booking_facility_name ' +
  '  FROM `pantry_orders` o ' +
  '  LEFT JOIN `users`      u  ON u.id  = o.user_id ' +
  '  LEFT JOIN `pantries`   p  ON p.id  = o.pantry_id ' +
  '  LEFT JOIN `sites`      s  ON s.id  = o.site_id ' +
  '  LEFT JOIN `floors`     fl ON fl.id = o.floor_id ' +
  '  LEFT JOIN `bookings`   b  ON b.id  = o.booking_id ' +
  '  LEFT JOIN `facilities` bf ON bf.id = b.facility_id ' +
  ' WHERE 1 = 1 ';

async function attachItems(orders) {
  if (orders.length === 0) return orders;
  const ids = orders.map((o) => o.id);
  const items = await query(
    'SELECT id, order_id, menu_item_id, item_name, quantity, unit_price ' +
    '  FROM `pantry_order_items` WHERE order_id IN (' + ids.map(() => '?').join(',') + ') ORDER BY id',
    ids
  );
  const byOrder = new Map();
  for (const it of items) {
    if (!byOrder.has(it.order_id)) byOrder.set(it.order_id, []);
    byOrder.get(it.order_id).push({
      id: it.id, menu_item_id: it.menu_item_id, item_name: it.item_name,
      quantity: Number(it.quantity), unit_price: Number(it.unit_price),
    });
  }
  return orders.map((o) => ({ ...o, items: byOrder.get(o.id) || [] }));
}

function shapeOrder(o) {
  const total = (o.items || []).reduce((sum, it) => sum + it.quantity * it.unit_price, 0);
  return {
    id: o.id,
    status: o.status,
    pantry_id: o.pantry_id, pantry_name: o.pantry_name,
    site_name: o.site_name, floor_name: o.floor_name,
    location_name: o.location_name,
    external_ref: o.external_ref,
    ordered_at: o.ordered_at, confirmed_at: o.confirmed_at, accepted_at: o.accepted_at,
    dispatched_at: o.dispatched_at, delivered_at: o.delivered_at, cancelled_at: o.cancelled_at,
    last_event_at: o.last_event_at,
    rating: o.rating, sync_error: o.sync_error, notes: o.notes,
    total: Math.round(total * 100) / 100,
    items: o.items || [],
    // The booking that was in progress when the order was placed (migration
    // 058). Feedback is per booking, so this is how a comment like "room was
    // fine, the food was not" is traced back to the pantry order.
    booking: o.booking_id ? {
      id: o.booking_id, title: o.booking_title || null, facility_name: o.booking_facility_name || null,
      start_at: o.booking_start_at || null, end_at: o.booking_end_at || null,
    } : null,
    // Who ordered — only meaningful on the admin list.
    user: o.user_id ? { id: o.user_id, name: [o.user_name, o.user_lname].filter(Boolean).join(' ') || o.user_email || null } : null,
  };
}

async function loadOrder(id) {
  const rows = await query(ORDER_SELECT + ' AND o.id = ? LIMIT 1', [id]);
  if (rows.length === 0) return null;
  return (await attachItems(rows))[0];
}

function mayRead(req, order) {
  if (req.user.role === 'super_admin') return true;
  if (order.tenant_id !== req.user.tenant_id) return false;
  return isAdmin(req) || order.user_id === req.user.id;
}

// GET /pantry-orders/mine  (?limit=)
exports.mine = asyncHandler(async function (req, res) {
  const limit = Math.min(Math.max(intOrNull(req.query.limit) || 50, 1), 200);
  const rows = await query(
    ORDER_SELECT + ' AND o.user_id = ? ORDER BY o.ordered_at DESC, o.id DESC LIMIT ' + limit,
    [req.user.id]
  );
  const orders = await attachItems(rows);
  return ok(res, orders.map(shapeOrder));
});

// GET /pantry-orders  (admins; ?status=, ?limit=, super_admin ?tenant_id=)
exports.list = asyncHandler(async function (req, res) {
  const tf = tenantFilter(req, 'o.tenant_id');
  const limit = Math.min(Math.max(intOrNull(req.query.limit) || 100, 1), 500);
  const params = [...tf.params];
  let sql = ORDER_SELECT + tf.sql;
  const status = String(req.query.status || '').trim();
  if (status) { sql += ' AND o.status = ?'; params.push(status); }
  sql += ' ORDER BY o.ordered_at DESC, o.id DESC LIMIT ' + limit;
  const orders = await attachItems(await query(sql, params));
  return ok(res, orders.map(shapeOrder));
});

// GET /pantry-orders/:id
exports.getOne = asyncHandler(async function (req, res) {
  const id = intOrNull(req.params.id);
  if (id === null) return fail(res, 'Invalid id', 400);
  const order = await loadOrder(id);
  if (!order || !mayRead(req, order)) return notFound(res, 'Order not found');
  return ok(res, shapeOrder(order));
});

// ---------------------------------------------------------------------------
// Placing an order
// ---------------------------------------------------------------------------

// Body items -> Map(menu_item_id -> quantity), validated.
function parseLines(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return { error: 'items is required' };
  const qty = new Map();
  for (const line of raw) {
    const id = intOrNull(line && line.menu_item_id);
    const q = intOrNull(line && line.quantity);
    if (!id || id < 1) return { error: 'Each item needs a menu_item_id' };
    if (!q || q < 1) return { error: 'Quantity must be at least 1' };
    qty.set(id, (qty.get(id) || 0) + q);
  }
  if (qty.size > MAX_LINES) return { error: 'Too many different items in one order (max ' + MAX_LINES + ')' };
  for (const q of qty.values()) if (q > MAX_QTY) return { error: 'Quantity per item cannot exceed ' + MAX_QTY };
  return { qty };
}

// The Embassy user id behind this FM user (users.external_id, set by the
// employee sync). Sodexo-style ids ("sodexo:12") are not Embassy users.
async function embassyUserIdOf(userId) {
  const rows = await query('SELECT external_id FROM `users` WHERE id = ? LIMIT 1', [userId]);
  const ext = rows.length ? String(rows[0].external_id || '').trim() : '';
  return /^\d+$/.test(ext) ? Number(ext) : null;
}

// The caller's approved booking that is running right now, to link the order
// to (migration 058). With several at once, prefer the one on the delivery
// room's floor, then its site, then the most recently started. Null if none —
// ordering without a booking is fine.
async function runningBookingOf(userId, tenantId, siteId, floorId, locationSourceRef) {
  // 061: a facility synced from the very room being delivered to wins outright
  // (facilities.source_ref = pantry_locations.source_ref = Embassy location id).
  const ref = locationSourceRef == null ? null : Number(locationSourceRef);
  const rows = await query(
    'SELECT b.id ' +
    '  FROM `bookings` b ' +
    '  INNER JOIN `facilities` f ON f.id = b.facility_id ' +
    " WHERE b.user_id = ? AND b.tenant_id = ? AND b.trash = 0 AND b.status = 'approved' " +
    '   AND b.start_at <= NOW() AND b.end_at >= NOW() ' +
    ' ORDER BY (? IS NOT NULL AND f.source_ref <=> ?) DESC, (f.floor_id <=> ?) DESC, (f.site_id <=> ?) DESC, b.start_at DESC, b.id DESC ' +
    ' LIMIT 1',
    [userId, tenantId, ref, ref, floorId, siteId]
  );
  return rows.length ? rows[0].id : null;
}

// Send one stored order to Embassy and record the outcome on the row.
// Returns { order, error } where error is an EmbassyApiError or null.
async function forwardToEmbassy(order) {
  const payload = {
    fms_ref: 'fms-' + order.id,
    user_id: order.embassy_user_id,
    pantry_loc_id: Number(order.pantry_source_ref),
    delivery_loc_id: Number(order.location_source_ref),
    items: order.items.map((it) => ({ item_id: Number(it.source_ref), qty: it.quantity })),
  };
  if (order.notes) payload.remark = order.notes;

  try {
    const data = await embassy.createPantryOrder(payload);
    const externalRef = intOrNull(data.order_id);
    // Normally 2 (confirmed). On a retry Embassy may hand back an order that
    // already moved on — reflect that status rather than rewinding it.
    const status = fromEmbassyCode(data.status) || 'confirmed';
    const tsCol = TIMESTAMP_COLUMN[status] || 'confirmed_at';
    await execute(
      'UPDATE `pantry_orders` SET status = ?, external_ref = ?, ' + tsCol + ' = COALESCE(' + tsCol + ', NOW()), ' +
      '       confirmed_at = COALESCE(confirmed_at, NOW()), last_event_at = NOW(), sync_error = NULL WHERE id = ?',
      [status, externalRef, order.id]
    );
    console.log('[pantry-orders] order ' + order.id + ' -> embassy order ' + externalRef + ' (' + status + (data.duplicate ? ', duplicate' : '') + ')');
    return { error: null };
  } catch (err) {
    if (!(err instanceof embassy.EmbassyApiError)) throw err;
    const reason = String(err.message || 'Embassy call failed').slice(0, 255);
    await execute(
      'UPDATE `pantry_orders` SET status = \'failed\', sync_error = ?, last_event_at = NOW() WHERE id = ?',
      [reason, order.id]
    );
    console.warn('[pantry-orders] order ' + order.id + ' failed to reach embassy (' + err.kind + '): ' + reason);
    return { error: err };
  }
}

// What the user sees when forwarding fails. Business rejections carry
// Embassy's own message (422); infrastructure problems get a generic line and
// the order stays retryable.
function respondForwardError(res, err, order) {
  const data = shapeOrder(order);
  if (err.kind === 'rejected') return fail(res, err.message, 422, { data });
  if (err.kind === 'disabled') return fail(res, 'Pantry ordering is not configured on this server. Please contact your administrator.', 503, { data });
  return fail(res, 'The pantry system could not be reached. Your order is saved — please retry in a moment.', 502, { data });
}

// POST /pantry-orders   { location_id, items: [{ menu_item_id, quantity }], notes? }
exports.create = asyncHandler(async function (req, res) {
  const b = req.body || {};
  const locationId = intOrNull(b.location_id);
  if (!locationId) return fail(res, 'location_id is required', 422);
  const parsed = parseLines(b.items);
  if (parsed.error) return fail(res, parsed.error, 422);
  const notes = String(b.notes || '').trim().slice(0, 255) || null;

  const loc = await loadLocation(req, locationId);
  if (!loc) return notFound(res, 'Location not found or not served by a pantry');

  if (!embassy.isConfigured()) {
    return fail(res, 'Pantry ordering is not configured on this server. Please contact your administrator.', 503);
  }

  const embassyUserId = await embassyUserIdOf(req.user.id);
  if (!embassyUserId) {
    return fail(res, 'Your FMS account is not linked to an Embassy user, so pantry orders cannot be placed from it.', 409);
  }

  // Every requested item must be on this pantry's current (synced) menu.
  const ids = [...parsed.qty.keys()];
  const menuRows = await query(
    'SELECT id, name, price, status, source_ref FROM `pantry_menu_items` ' +
    ' WHERE pantry_id = ? AND id IN (' + ids.map(() => '?').join(',') + ')',
    [loc.pantry_id, ...ids]
  );
  const menu = new Map(menuRows.map((m) => [m.id, m]));
  for (const id of ids) {
    const m = menu.get(id);
    if (!m || Number(m.status) !== 1) return fail(res, 'An item you picked is no longer on the menu. Please refresh and try again.', 422);
    if (!m.source_ref) return fail(res, 'Item "' + m.name + '" cannot be ordered through Embassy.', 422);
  }

  // Delivery target in Embassy ids. The "every room" entry has no room of its
  // own: deliver to the pantry itself (Embassy's loc_map 0 accepts any room,
  // and the pantry room is on the same campus).
  const wildcard = Number(loc.is_wildcard) === 1;
  const deliveryRef = wildcard ? Number(loc.pantry_source_ref) : Number(loc.source_ref);
  const locationName = wildcard ? ('At the pantry (' + loc.pantry_name + ')') : loc.name;

  const bookingId = await runningBookingOf(req.user.id, loc.tenant_id, loc.site_id, loc.floor_id, wildcard ? null : loc.source_ref);

  const orderId = await withTransaction(async function (conn) {
    const [r] = await conn.execute(
      'INSERT INTO `pantry_orders` (tenant_id, user_id, booking_id, pantry_id, site_id, floor_id, location_name, location_source_ref, ' +
      '                             status, source_system, notes, ordered_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, \'pending_sync\', ?, ?, NOW())',
      [loc.tenant_id, req.user.id, bookingId, loc.pantry_id, loc.site_id, loc.floor_id, locationName, deliveryRef, SRC, notes]
    );
    for (const id of ids) {
      const m = menu.get(id);
      await conn.execute(
        'INSERT INTO `pantry_order_items` (order_id, menu_item_id, item_name, quantity, unit_price, source_ref) VALUES (?, ?, ?, ?, ?, ?)',
        [r.insertId, m.id, m.name, parsed.qty.get(id), Number(m.price) || 0, m.source_ref]
      );
    }
    return r.insertId;
  });

  const outcome = await forwardToEmbassy({
    id: orderId,
    embassy_user_id: embassyUserId,
    pantry_source_ref: loc.pantry_source_ref,
    location_source_ref: deliveryRef,
    notes,
    items: ids.map((id) => ({ source_ref: menu.get(id).source_ref, quantity: parsed.qty.get(id) })),
  });

  const order = await loadOrder(orderId);
  if (outcome.error) return respondForwardError(res, outcome.error, order);
  return created(res, shapeOrder(order), 'Order placed');
});

// POST /pantry-orders/:id/retry  — re-send a failed order (same fms_ref, so
// Embassy returns the existing order if it did get through the first time).
exports.retry = asyncHandler(async function (req, res) {
  const id = intOrNull(req.params.id);
  if (id === null) return fail(res, 'Invalid id', 400);
  const order = await loadOrder(id);
  if (!order || !mayRead(req, order)) return notFound(res, 'Order not found');
  if (order.status !== 'failed' && order.status !== 'pending_sync') {
    return fail(res, 'Only failed orders can be retried', 409);
  }
  if (order.source_system !== SRC) return fail(res, 'This order is not an Embassy order', 409);

  const embassyUserId = await embassyUserIdOf(order.user_id);
  if (!embassyUserId) return fail(res, 'The ordering user is not linked to an Embassy user', 409);
  const pantry = await query('SELECT source_ref FROM `pantries` WHERE id = ? LIMIT 1', [order.pantry_id]);
  if (!pantry.length || !pantry[0].source_ref) return fail(res, 'The pantry is no longer linked to Embassy', 409);
  const lines = await query(
    'SELECT source_ref, quantity FROM `pantry_order_items` WHERE order_id = ? ORDER BY id', [order.id]
  );
  if (lines.some((l) => !l.source_ref)) return fail(res, 'An item on this order has no Embassy reference', 409);

  const outcome = await forwardToEmbassy({
    id: order.id,
    embassy_user_id: embassyUserId,
    pantry_source_ref: pantry[0].source_ref,
    location_source_ref: order.location_source_ref,
    notes: order.notes,
    items: lines.map((l) => ({ source_ref: l.source_ref, quantity: Number(l.quantity) })),
  });

  const fresh = await loadOrder(order.id);
  if (outcome.error) return respondForwardError(res, outcome.error, fresh);
  return ok(res, shapeOrder(fresh), 'Order sent');
});
