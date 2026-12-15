// Fake Embassy for LOCAL pantry-order testing (no real Embassy, no SMS).
//
// Stands in for the two Embassy endpoints FMS calls and then plays the status
// webhooks back into FMS, so you can watch an order go
//   pending → confirmed → accepted → dispatched → delivered
// in the FMS UI without touching Embassy dev.
//
//   1. node scripts/fake-embassy.js                 (keep it running)
//   2. backend/.env:  EMBASSY_API_URL=http://127.0.0.1:4097   (no trailing slash)
//      restart the FMS backend
//   3. FMS UI → Pantry → pick a location → order. Status changes by itself.
//
// Endpoints (same contract as Embassy, see docs/embassy-side-changes.md):
//   POST /fms/pantry/order   X-FMS-Secret: <EMBASSY_SHARED_SECRET>
//                            → { status, msg, data: { order_id, status: 2 } }
//                            idempotent on fms_ref like the real one
//   POST /fms/feedback       X-FMS-Secret  → { status: true }  (feedback webhook target)
//
// After each new order it POSTs to FMS
//   /api/webhooks/embassy/pantry-order  (X-Embassy-Webhook-Secret)
// with status 4 (accepted), 6 (dispatched), 9 (delivered), FAKE_EMBASSY_STEP_MS apart.
//
// Env (all optional):
//   FAKE_EMBASSY_PORT      default 4097
//   FAKE_EMBASSY_STEP_MS   delay between status steps, default 8000
//   FAKE_EMBASSY_MODE      ok (default) | reject (422 like "item not on menu") | down (HTTP 500)
//   FAKE_EMBASSY_AUTOPLAY  set to 0 to NOT send the status webhooks
//   FMS_URL                default http://127.0.0.1:<PORT from .env or 4002>
// Secrets come from backend/.env: EMBASSY_SHARED_SECRET (+ EMBASSY_WEBHOOK_SECRET if set).

const path = require('path');
const http = require('http');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const PORT = Number(process.env.FAKE_EMBASSY_PORT || 4097);
const STEP_MS = Number(process.env.FAKE_EMBASSY_STEP_MS || 8000);
const MODE = String(process.env.FAKE_EMBASSY_MODE || 'ok').toLowerCase();
const AUTOPLAY = String(process.env.FAKE_EMBASSY_AUTOPLAY || '1') !== '0';
const FMS_URL = (process.env.FMS_URL || ('http://127.0.0.1:' + (process.env.PORT || 4002))).replace(/\/+$/, '');
const API_SECRET = process.env.EMBASSY_SHARED_SECRET || '';
const WEBHOOK_SECRET = process.env.EMBASSY_WEBHOOK_SECRET || process.env.EMBASSY_SHARED_SECRET || '';

if (!API_SECRET) {
  console.error('[fake-embassy] EMBASSY_SHARED_SECRET is not set in backend/.env — FMS could never authenticate. Aborting.');
  process.exit(1);
}

// Order ids must never repeat across restarts: FMS keeps external_ref unique,
// so a reused id would be refused (409) like a real duplicate. Seed from the
// clock (last 8 digits of the ms timestamp) and count up from there.
let nextOrderId = Number(String(Date.now()).slice(-8));
const byFmsRef = new Map();   // fms_ref -> order_id (idempotency, like Embassy)
const stamp = () => new Date().toTimeString().slice(0, 8);
const log = (...a) => console.log('[fake-embassy ' + stamp() + ']', ...a);

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

// Play Embassy's status codes back into FMS, one step at a time.
async function autoplay(orderId) {
  const steps = [[4, 'accepted'], [6, 'dispatched'], [9, 'delivered']];
  for (let i = 0; i < steps.length; i++) {
    await new Promise((r) => setTimeout(r, STEP_MS));
    const [code, word] = steps[i];
    const at = new Date().toISOString().slice(0, 19).replace('T', ' ');
    try {
      const r = await fetch(FMS_URL + '/api/webhooks/embassy/pantry-order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Embassy-Webhook-Secret': WEBHOOK_SECRET },
        body: JSON.stringify({ event_id: 'fake-' + orderId + '-' + code, order_id: orderId, status: code, at }),
      });
      let body = null; try { body = await r.json(); } catch { /* not json */ }
      const outcome = body && body.data ? body.data.outcome + ' → ' + body.data.status : (body && body.msg) || '';
      log('webhook order ' + orderId + ' status ' + code + ' (' + word + ') → FMS ' + r.status + ' ' + outcome);
    } catch (e) {
      log('webhook order ' + orderId + ' status ' + code + ' FAILED to reach FMS at ' + FMS_URL + ': ' + e.message);
    }
  }
}

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    const url = req.url.replace(/\/{2,}/g, '/').split('?')[0];

    if (req.method !== 'POST') return json(res, 404, { status: false, msg: 'Not found' });
    if (req.headers['x-fms-secret'] !== API_SECRET) {
      log(url + ' → 401 (X-FMS-Secret missing or wrong)');
      return json(res, 401, { status: false, msg: 'Unauthorized' });
    }
    let p = {};
    try { p = body ? JSON.parse(body) : {}; } catch { return json(res, 422, { status: false, msg: 'Invalid JSON' }); }

    if (/\/fms\/feedback$/.test(url)) {
      log('feedback received: rating ' + (p.rating && p.rating.id) + ' user ' + (p.user && p.user.embassy_user_id) + ' stars ' + (p.rating && p.rating.stars));
      return json(res, 200, { status: true, msg: 'Feedback stored (fake)' });
    }

    if (/\/fms\/pantry\/order$/.test(url)) {
      const items = Array.isArray(p.items) ? p.items : [];
      if (MODE === 'down') { log('order → 500 (FAKE_EMBASSY_MODE=down)'); return json(res, 500, { status: false, msg: 'Server Error' }); }
      if (MODE === 'reject') {
        log('order → 422 (FAKE_EMBASSY_MODE=reject)');
        return json(res, 422, { status: false, msg: "Item(s) not on today's menu: " + items.map((i) => i.item_id).join(', ') });
      }
      const existing = p.fms_ref ? byFmsRef.get(String(p.fms_ref)) : null;
      if (existing) {
        log('order fms_ref ' + p.fms_ref + ' again → duplicate, order_id ' + existing);
        return json(res, 200, { status: true, msg: 'Order already exists', data: { order_id: existing, status: 2, duplicate: true } });
      }
      const orderId = nextOrderId++;
      if (p.fms_ref) byFmsRef.set(String(p.fms_ref), orderId);
      log('NEW order ' + orderId + ' ← fms_ref ' + p.fms_ref + ', user ' + p.user_id + ', pantry loc ' + p.pantry_loc_id + ', deliver to loc ' + p.delivery_loc_id + ', items ' + items.map((i) => i.item_id + ' x' + i.qty).join(', '));
      if (AUTOPLAY) autoplay(orderId);
      return json(res, 200, { status: true, msg: 'Order Placed Successfully', data: { order_id: orderId, status: 2, items } });
    }

    log(url + ' → 404');
    return json(res, 404, { status: false, msg: 'Not found' });
  });
});

server.listen(PORT, '127.0.0.1', () => {
  log('listening on http://127.0.0.1:' + PORT + '  mode=' + MODE + '  autoplay=' + (AUTOPLAY ? STEP_MS + 'ms steps' : 'off') + '  FMS=' + FMS_URL);
  log('backend/.env needs:  EMBASSY_API_URL=http://127.0.0.1:' + PORT + '   (then restart the FMS backend)');
});
