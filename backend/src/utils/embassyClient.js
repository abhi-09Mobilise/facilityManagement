// HTTP client for calls FMS makes TO Embassy (server-to-server).
//
// Calls today: create a pantry order (POST /api/fms/pantry/order, see
// docs/embassy-side-changes.md) and push a facility rating
// (POST /api/fms/feedback, see docs/fms-feedback-webhook.md).
// Auth is the shared secret (EMBASSY_SHARED_SECRET), sent as X-FMS-Secret —
// the same secret Embassy uses for the SSO handshake and the status webhook.
//
// Uses Node's global fetch (Node 18+). Every failure is turned into an
// EmbassyApiError so the controller can decide what the user sees and what
// goes into pantry_orders.sync_error. Nothing here is swallowed silently.

const config = require('../config');

class EmbassyApiError extends Error {
  /**
   * @param {'disabled'|'network'|'timeout'|'http'|'rejected'|'malformed'} kind
   *   disabled  - EMBASSY_API_URL / secret not configured
   *   network   - could not connect
   *   timeout   - no response within apiTimeoutMs
   *   http      - 5xx / unexpected status (Embassy broke)
   *   rejected  - Embassy answered 4xx with status:false (business rule: item
   *               not on menu, pantry does not serve the room, ...)
   *   malformed - 2xx but body not in the expected envelope
   */
  constructor(kind, message, httpStatus, body) {
    super(message);
    this.name = 'EmbassyApiError';
    this.kind = kind;
    this.httpStatus = httpStatus || null;
    this.body = body || null;
  }
  /** True when retrying the same request later could succeed. */
  get retryable() {
    return this.kind === 'network' || this.kind === 'timeout' || this.kind === 'http';
  }
}

function isConfigured() {
  return Boolean(config.embassy.apiUrl && config.embassy.sharedSecret);
}

async function post(path, payload) {
  if (!isConfigured()) {
    throw new EmbassyApiError('disabled', 'Embassy API is not configured on this server (EMBASSY_API_URL / EMBASSY_SHARED_SECRET).');
  }
  const url = config.embassy.apiUrl + path;
  const controller = new AbortController();
  const timer = setTimeout(function () { controller.abort(); }, config.embassy.apiTimeoutMs);

  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'X-FMS-Secret': config.embassy.sharedSecret,
        'Referer': config.embassy.apiUrl || 'https://embassydev.mobilisepro.com/',  // Embassy uses this to detect FMS vs. other clients
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new EmbassyApiError('timeout', 'Embassy did not answer within ' + config.embassy.apiTimeoutMs + 'ms');
    }
    throw new EmbassyApiError('network', 'Could not reach Embassy: ' + (err && err.message));
  } finally {
    clearTimeout(timer);
  }

  let body = null;
  const text = await res.text();
  try { body = text ? JSON.parse(text) : null; } catch (_) { body = null; }

  if (res.status >= 500) {
    throw new EmbassyApiError('http', 'Embassy error (HTTP ' + res.status + ')', res.status, body);
  }
  if (res.status === 401 || res.status === 503) {
    // Our secret is wrong, or Embassy has none configured — an ops problem,
    // not something the user did. Still retryable once fixed.
    throw new EmbassyApiError('http', (body && body.msg) || ('Embassy refused the request (HTTP ' + res.status + ')'), res.status, body);
  }
  if (!res.ok || !body || body.status !== true) {
    // Embassy's own envelope: { status: false, msg }. 4xx with a message is
    // a business rejection; anything else unparseable is malformed.
    if (body && typeof body.msg === 'string') {
      throw new EmbassyApiError('rejected', body.msg, res.status, body);
    }
    throw new EmbassyApiError('malformed', 'Unexpected response from Embassy (HTTP ' + res.status + ')', res.status, body);
  }
  return body.data || {};
}

/**
 * Create a pantry order in Embassy for an Embassy user.
 *
 * @param {{ fms_ref: string, user_id: number, pantry_loc_id: number,
 *           delivery_loc_id: number, items: {item_id:number, qty:number}[],
 *           remark?: string, pc_id?: number }} payload
 * @returns {Promise<{ order_id: number, status: number, duplicate?: boolean, items?: any[] }>}
 */
async function createPantryOrder(payload) {
  return post('/fms/pantry/order', payload);
}

/** Generic authenticated POST to Embassy (path relative to EMBASSY_API_URL). */
async function postJson(path, payload) {
  return post(path, payload);
}

module.exports = { createPantryOrder, postJson, isConfigured, EmbassyApiError };
