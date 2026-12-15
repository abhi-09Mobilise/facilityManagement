// Inbound webhooks from external systems. No user session: each route gates
// on a shared secret, like the cron module.
//
// POST /api/webhooks/embassy/pantry-order
//   Header: X-Embassy-Webhook-Secret: <EMBASSY_WEBHOOK_SECRET from .env>
//   Body:   { event_id?, order_id, status, at? }
//     event_id  unique id of this message (string). If absent we derive one
//               from order_id + status + at so retries still dedupe.
//     order_id  Embassy's order id (60_pntry_order.order_id)
//     status    Embassy ord_status code 2|4|6|9|3, or a word:
//               'confirmed'|'accepted'|'dispatched'|'delivered'|'cancelled'
//               (Embassy lifecycle: 2 Order Confirm -> 4 Order Preparation ->
//                6 Order Dispatch (dlvrd_on set) -> 9 Reached on site; 3 Cancel)
//     at        when it happened, 'YYYY-MM-DD HH:MM:SS' or ISO; default now
//
// Rules (docs/embassy-pantry-webhook.md):
//   - Only orders placed FROM FM exist in pantry_orders. Unknown order_id ->
//     200 { outcome: 'ignored' } (never an error, so Embassy doesn't retry).
//   - Same event_id again -> 200 { outcome: 'duplicate' }, nothing re-applied.
//   - Status never moves backwards (delivered -> accepted is 'stale').
//     delivered (9) and cancelled (3) are final.
//   - Every message is stored in pantry_order_events with its outcome.
//   - 400 only for a payload we cannot understand; 401 for a bad secret;
//     503 when the secret is not configured; 500 on DB trouble (safe to retry).

const crypto = require('crypto');
const { query, withTransaction } = require('../../db/pool');
const { ok, fail } = require('../../utils/response');
const asyncHandler = require('../../utils/asyncHandler');

const SRC = 'embassy';

// Status vocabulary + Embassy code mapping live in pantryOrders/status.js so
// the order module (FM -> Embassy) and this receiver (Embassy -> FM) agree.
const { EMBASSY_CODES, STATUS_WORDS, RANK, TIMESTAMP_COLUMN } = require('../pantryOrders/status');

function safeEqual(a, b) {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// Secret: EMBASSY_WEBHOOK_SECRET if set, else the SSO shared secret
// (EMBASSY_SHARED_SECRET) — the same value Embassy holds as FMS_SSO_SECRET,
// so one shared secret covers SSO, the order API and this webhook.
exports.requireWebhookSecret = function (req, res, next) {
  const expected = process.env.EMBASSY_WEBHOOK_SECRET || process.env.EMBASSY_SHARED_SECRET;
  if (!expected) {
    console.warn('[webhooks] neither EMBASSY_WEBHOOK_SECRET nor EMBASSY_SHARED_SECRET is set — endpoint disabled');
    return fail(res, 'Webhook disabled (set EMBASSY_SHARED_SECRET or EMBASSY_WEBHOOK_SECRET in .env)', 503);
  }
  const got = req.get('x-embassy-webhook-secret') || req.query.key || '';
  if (!got || !safeEqual(got, expected)) return fail(res, 'Forbidden', 401);
  return next();
};

// Accept a numeric Embassy code or an FM status word. Returns null if unknown.
function mapStatus(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const s = String(raw).trim().toLowerCase();
  if (EMBASSY_CODES[s]) return EMBASSY_CODES[s];
  if (STATUS_WORDS[s]) return STATUS_WORDS[s];
  return null;
}

// 'YYYY-MM-DD HH:MM:SS', ISO 8601, or epoch seconds/millis -> MySQL DATETIME.
// Unparsable / absent -> now.
function pad2(n) { return (n < 10 ? '0' : '') + n; }
function toMysqlDatetime(d) {
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' +
    pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
}
function parseEventAt(raw) {
  if (raw === null || raw === undefined || raw === '') return toMysqlDatetime(new Date());
  const s = String(raw).trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) return s;              // already MySQL shape
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s + ' 00:00:00';
  if (/^\d{10}$/.test(s)) return toMysqlDatetime(new Date(Number(s) * 1000)); // epoch seconds
  if (/^\d{13}$/.test(s)) return toMysqlDatetime(new Date(Number(s)));        // epoch millis
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? toMysqlDatetime(new Date()) : toMysqlDatetime(d);
}

exports.embassyPantryOrder = asyncHandler(async function (req, res) {
  const b = req.body || {};
  const orderId = Number(b.order_id);
  const status = mapStatus(b.status);
  const eventAt = parseEventAt(b.at || b.status_at || b.updated_at);
  const statusIn = b.status === undefined ? null : String(b.status).slice(0, 40);
  const eventId = String(b.event_id || ('' + orderId + ':' + (status || statusIn) + ':' + eventAt)).slice(0, 120);
  const payload = JSON.stringify(b).slice(0, 8000);

  // Malformed -> record it (if we can) and answer 400 so Embassy's log shows it.
  if (!Number.isInteger(orderId) || orderId <= 0 || !status) {
    try {
      await query(
        'INSERT IGNORE INTO `pantry_order_events` (source_system, event_id, external_ref, status_in, status, event_at, outcome, payload) ' +
        "VALUES (?, ?, ?, ?, NULL, ?, 'invalid', ?)",
        [SRC, eventId, Number.isInteger(orderId) && orderId > 0 ? orderId : null, statusIn, eventAt, payload]
      );
    } catch (e) { /* best effort */ }
    return fail(res, 'order_id (positive integer) and status (2|4|6|9|3 or confirmed|accepted|dispatched|delivered|cancelled) are required', 400);
  }

  // 1) Store the event. A retried delivery hits the unique key -> duplicate.
  try {
    await query(
      'INSERT INTO `pantry_order_events` (source_system, event_id, external_ref, status_in, status, event_at, outcome, payload) ' +
      "VALUES (?, ?, ?, ?, ?, ?, 'received', ?)",
      [SRC, eventId, orderId, statusIn, status, eventAt, payload]
    );
  } catch (e) {
    if (e && e.code === 'ER_DUP_ENTRY') {
      console.log('[webhooks] embassy pantry-order duplicate event ' + eventId);
      return ok(res, { outcome: 'duplicate', event_id: eventId }, 'Already processed');
    }
    throw e;
  }

  // 2) Apply to the order, if it is one of ours.
  let outcome = 'ignored';
  let fmOrderId = null;
  let previous = null;
  await withTransaction(async function (conn) {
    const [rows] = await conn.execute(
      'SELECT id, status FROM `pantry_orders` WHERE source_system = ? AND external_ref = ? LIMIT 1 FOR UPDATE',
      [SRC, orderId]
    );
    if (rows.length === 0) { outcome = 'ignored'; }
    else {
      fmOrderId = rows[0].id;
      previous = rows[0].status;
      if (previous === status) {
        outcome = 'noop';
      } else if (RANK[status] < RANK[previous] || (RANK[previous] >= 4 && previous !== status)) {
        // backwards move, or order already final (delivered / cancelled)
        outcome = 'stale';
      } else {
        const col = TIMESTAMP_COLUMN[status];
        await conn.execute(
          'UPDATE `pantry_orders` SET status = ?, `' + col + '` = ?, last_event_at = ? WHERE id = ?',
          [status, eventAt, eventAt, fmOrderId]
        );
        outcome = 'applied';
      }
    }
    await conn.execute(
      'UPDATE `pantry_order_events` SET order_id = ?, outcome = ? WHERE source_system = ? AND event_id = ?',
      [fmOrderId, outcome, SRC, eventId]
    );
  });

  console.log('[webhooks] embassy pantry-order ' + orderId + ' -> ' + status + ' : ' + outcome +
    (fmOrderId ? ' (fm order ' + fmOrderId + (previous ? ', was ' + previous : '') + ')' : ''));
  return ok(res, { outcome, event_id: eventId, order_id: orderId, fm_order_id: fmOrderId, status, previous_status: previous });
});
