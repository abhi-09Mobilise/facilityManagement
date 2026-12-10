// Single place for the pantry_orders status vocabulary (migration 057) and
// how Embassy's ord_status codes map onto it. Shared by the order module
// (FM -> Embassy) and the webhook receiver (Embassy -> FM).
//
// Embassy lifecycle (PantryMgmtController::OrderStatusUpdate,
// getOrderStatusMaster): 2 Order Confirm -> 4 Order Preparation ->
// 6 Order Dispatch -> 9 Reached on site.  3 = Order Cancel.

const EMBASSY_CODES = { 2: 'confirmed', 4: 'accepted', 6: 'dispatched', 9: 'delivered', 3: 'cancelled' };

// Words we accept on the webhook, incl. Embassy's own labels as aliases.
const STATUS_WORDS = {
  confirmed: 'confirmed', confirm: 'confirmed',
  accepted: 'accepted', preparation: 'accepted', preparing: 'accepted',
  dispatched: 'dispatched', dispatch: 'dispatched',
  delivered: 'delivered', reached: 'delivered',
  cancelled: 'cancelled', canceled: 'cancelled', cancel: 'cancelled',
};

// Lifecycle rank: an event may only move an order forward; 4 = final.
const RANK = { pending_sync: 0, failed: 0, confirmed: 1, accepted: 2, dispatched: 3, delivered: 4, cancelled: 4 };

const TIMESTAMP_COLUMN = {
  confirmed: 'confirmed_at', accepted: 'accepted_at', dispatched: 'dispatched_at',
  delivered: 'delivered_at', cancelled: 'cancelled_at',
};

// Statuses the user still has to wait on (drives UI polling).
const ACTIVE_STATUSES = ['pending_sync', 'confirmed', 'accepted', 'dispatched'];
const FINAL_STATUSES = ['delivered', 'cancelled'];

/** Embassy numeric ord_status -> FM status word, or null if unknown. */
function fromEmbassyCode(code) {
  return EMBASSY_CODES[Number(code)] || null;
}

module.exports = {
  EMBASSY_CODES, STATUS_WORDS, RANK, TIMESTAMP_COLUMN,
  ACTIVE_STATUSES, FINAL_STATUSES, fromEmbassyCode,
};
