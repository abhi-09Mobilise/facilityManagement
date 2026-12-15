// Embassy Pantry Bridge — HTTP service.
//
// Single endpoint:
//   GET /pantry/aggregated?scope_id=<pc_id>&from=<YYYY-MM-DD>&to=<YYYY-MM-DD>
//     Headers: X-Bridge-Secret: <BRIDGE_SECRET from .env>
//
// Returns the exact JSON shape the FM dashboard's pantry widget consumes
// (see src/transformer.js).
//
// Two run modes:
//   BRIDGE_MODE=mock → canned data, no DB touched (dev / FM-side wiring tests)
//   BRIDGE_MODE=live → runs Q1–Q6 against Embassy MySQL

require('dotenv').config();

const express = require('express');
const cors = require('cors');

const db = require('./db');
const queries = require('./queries');
const { toFmShape } = require('./transformer');
const { mockAggregate } = require('./mock');
const orgHierarchy = require('./orgHierarchy'); // masters read (org/site/building/floor)
const fmDb = require('./fmDb');                 // FM write pool (daily sync)
const importHierarchy = require('./importHierarchy'); // Embassy -> FM upsert worker
const importUsers = require('./importUsers');         // Embassy employees -> FM users
const importPantry = require('./importPantry');       // Embassy pantry rooms / menus / served rooms -> FM pantry tables
const importLocations = require('./importLocations');   // Embassy locations -> FM facilities (FM migration 061)
const syncPantry = require('./syncPantry');             // Embassy pantry aggregates -> FM embassy_pantry_daily (POST /pantry/sync)

const app = express();

// --- CORS: comma-separated list in CORS_ORIGIN, or '*' for open ---
const corsEnv = process.env.CORS_ORIGIN || '*';
const corsList = corsEnv === '*'
  ? null
  : corsEnv.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
app.use(cors({
  origin: function corsOriginFn(origin, cb) {
    if (!origin) return cb(null, true);              // server-to-server / curl
    if (corsList === null) return cb(null, true);
    if (corsList.includes(origin)) return cb(null, true);
    return cb(new Error('CORS: origin ' + origin + ' not allowed'));
  },
}));

app.use(express.json({ limit: '256kb' }));

// --- Shared-secret auth ---
// Every request must carry X-Bridge-Secret matching BRIDGE_SECRET. In mock
// mode we still enforce the header — this way the FM backend's auth
// contract is identical in both modes.
app.use(function sharedSecret(req, res, next) {
  // Health probe is open so uptime checks don't need to carry the secret.
  if (req.path === '/health') return next();
  const expected = String(process.env.BRIDGE_SECRET || '').trim();
  const got = String(req.header('x-bridge-secret') || '').trim();
  if (!expected) {
    return res.status(500).json({ status: false, msg: 'BRIDGE_SECRET not configured' });
  }
  if (got !== expected) {
    return res.status(401).json({ status: false, msg: 'Invalid bridge secret' });
  }
  return next();
});

// --- Health ---
app.get('/health', function (req, res) {
  res.json({
    status: true,
    mode: currentMode(),
    uptime_s: Math.round(process.uptime()),
  });
});

// --- Main aggregation endpoint ---
app.get('/pantry/aggregated', async function (req, res) {
  const pcId = parseInt(req.query.scope_id, 10);
  if (!Number.isFinite(pcId) || pcId <= 0) {
    return res.status(400).json({ status: false, msg: 'scope_id (pc_id) is required' });
  }

  const to = normaliseIsoDate(req.query.to, todayIso());
  const from = normaliseIsoDate(req.query.from, isoDaysAgo(to, 30));

  // Query window uses half-open [from, to+1day) so the "to" day is included.
  const fromDt = from + ' 00:00:00';
  const toDt   = isoDaysAgo(to, -1) + ' 00:00:00'; // to + 1 day

  try {
    if (currentMode() === 'mock') {
      const payload = mockAggregate(pcId, fromDt, toDt);
      // Overwrite window with the clean from/to we parsed (mock uses the
      // same, this is just cosmetic consistency).
      payload.window = { from, to };
      return res.json({ status: true, data: payload });
    }

    const agg = await queries.aggregateAll(pcId, fromDt, toDt);
    const payload = toFmShape(agg, { from, to });
    return res.json({ status: true, data: payload });
  } catch (err) {
    console.error('[bridge] aggregate failed:', err && err.message);
    return res.status(502).json({
      status: false,
      msg: 'Embassy aggregator failed',
      detail: err && err.message,
    });
  }
});

// --- Pantry -> FM sync (manual trigger for the daily aggregate sync) ---
// POST /pantry/sync?pc_id=<embassy pc_id>&tenant_id=<fm tenant>[&days=90][&dry_run=1]
// WRITES to the FM DB (embassy_pantry_daily + _item_daily). The daily schedule
// below calls the same runPantrySync().
app.post('/pantry/sync', async function (req, res) {
  const pcId = parseInt(req.query.pc_id, 10);
  const tenantId = parseInt(req.query.tenant_id, 10);
  const days = parseInt(req.query.days, 10) || 90;
  const dryRun = req.query.dry_run === '1' || req.query.dry_run === 'true';
  if (!Number.isFinite(pcId) || pcId <= 0 || !Number.isFinite(tenantId) || tenantId <= 0) {
    return res.status(400).json({ status: false, msg: 'pc_id and tenant_id are required' });
  }
  try {
    const data = await syncPantry.runPantrySync({ pcId, tenantId, days, dryRun });
    return res.json({ status: true, data });
  } catch (err) {
    console.error('[bridge] pantry sync failed:', err && err.message);
    return res.status(502).json({ status: false, msg: 'Embassy pantry sync failed', detail: err && err.message });
  }
});

// --- Org-hierarchy read (masters import) ---
// GET /org/hierarchy?org_id=<embassy org id, e.g. 13>
// Returns organisations (pl) + pc→pl map + sites (block) + buildings + floors,
// all scoped to org_id and trash=0. READ-ONLY. The FM importer upserts from this.
app.get('/org/hierarchy', async function (req, res) {
  const orgId = parseInt(req.query.org_id, 10);
  if (!Number.isFinite(orgId) || orgId <= 0) {
    return res.status(400).json({ status: false, msg: 'org_id is required' });
  }
  try {
    const data = currentMode() === 'mock'
      ? orgHierarchy.mockHierarchy(orgId)
      : await orgHierarchy.fetchHierarchyLive(orgId);
    return res.json({ status: true, data });
  } catch (err) {
    console.error('[bridge] org/hierarchy failed:', err && err.message);
    return res.status(502).json({ status: false, msg: 'Embassy org-hierarchy read failed', detail: err && err.message });
  }
});

// --- Org-hierarchy import (manual trigger for the daily FM sync) ---
// POST /org/import?org_id=13&tenant_id=10[&dry_run=1][&only=hierarchy|users|locations|pantry]
// WRITES to the FM DB (upsert). The daily schedule below calls the same
// workers; this endpoint lets ops run them on demand or dry-run them.
app.post('/org/import', async function (req, res) {
  const orgId = parseInt(req.query.org_id || process.env.EMBASSY_ORG_ID || '13', 10);
  const tenantId = parseInt(req.query.tenant_id || process.env.FM_TENANT_ID || '10', 10);
  const dryRun = String(req.query.dry_run || '') === '1';
  // ?only=hierarchy|users|pantry lets ops run a single stage; default runs all
  // three in dependency order: hierarchy first (users attach to freshly-synced
  // organisations), pantry last (pantries attach to synced sites/floors).
  const only = String(req.query.only || '').toLowerCase();
  if (only && !['hierarchy', 'users', 'locations', 'pantry'].includes(only)) {
    return res.status(400).json({ status: false, msg: 'only must be hierarchy, users, locations or pantry' });
  }
  // `locations` (Embassy rooms -> FM facilities, migration 061) joins a default
  // run only when EMBASSY_SYNC_LOCATIONS=true; ?only=locations runs it on demand.
  const stages = only ? [only] : ['hierarchy', 'users'].concat(locationsSyncEnabled() ? ['locations'] : [], ['pantry']);
  try {
    const data = {};
    if (stages.includes('hierarchy')) data.hierarchy = await importHierarchy.runImport({ orgId, tenantId, dryRun });
    if (stages.includes('users'))     data.users     = await importUsers.runImport({ orgId, tenantId, dryRun });
    if (stages.includes('locations')) data.locations = await importLocations.runImport({ orgId, tenantId, dryRun });
    if (stages.includes('pantry'))    data.pantry    = await importPantry.runImport({ orgId, tenantId, dryRun });
    return res.json({ status: true, data });
  } catch (err) {
    console.error('[bridge] org/import failed:', err && err.message);
    return res.status(502).json({ status: false, msg: 'Embassy->FM import failed', detail: err && err.message });
  }
});

// --- Debug: discover which pc_ids actually have data + the overall
//     date range of orders in the table. Useful on first integration
//     to pick a scope_id that returns rows. Live mode only — mock mode
//     always returns empty here.
app.get('/pantry/debug/pc-ids', async function (req, res) {
  if (currentMode() !== 'live') {
    return res.json({ status: true, mode: 'mock', data: { note: 'debug endpoint is live-mode only' } });
  }
  try {
    const topPc = await db.query(
      'SELECT pc_id, COUNT(*) AS orders ' +
      '  FROM `60_pntry_order` ' +
      ' GROUP BY pc_id ' +
      ' ORDER BY orders DESC ' +
      ' LIMIT 10'
    );
    const range = await db.query(
      'SELECT COUNT(*) AS total, ' +
      '       MIN(created_at) AS min_created, ' +
      '       MAX(created_at) AS max_created ' +
      '  FROM `60_pntry_order`'
    );
    return res.json({
      status: true,
      mode: 'live',
      data: {
        total_orders: Number(range[0].total || 0),
        oldest_order: range[0].min_created,
        newest_order: range[0].max_created,
        top_pc_ids:   topPc.map(function (r) { return { pc_id: Number(r.pc_id), orders: Number(r.orders) }; }),
      },
    });
  } catch (err) {
    return res.status(502).json({ status: false, msg: 'debug query failed', detail: err && err.message });
  }
});

// --- Debug: inspect a single pc_id — order count, created_at + order_date
//     range, status breakdown, and 3 sample raw rows. Used to figure out
//     why an aggregated query returns zero despite the pc_id being listed
//     in /pantry/debug/pc-ids.
app.get('/pantry/debug/inspect', async function (req, res) {
  if (currentMode() !== 'live') {
    return res.json({ status: true, mode: 'mock', data: { note: 'debug endpoint is live-mode only' } });
  }
  const pcId = parseInt(req.query.pc_id, 10);
  if (!Number.isFinite(pcId) || pcId <= 0) {
    return res.status(400).json({ status: false, msg: 'pc_id is required' });
  }
  try {
    const summary = await db.query(
      'SELECT COUNT(*) AS total, ' +
      '       SUM(CASE WHEN created_at IS NULL OR created_at = "0000-00-00 00:00:00" THEN 1 ELSE 0 END) AS null_created, ' +
      '       MIN(created_at) AS min_created, MAX(created_at) AS max_created, ' +
      '       MIN(order_date) AS min_order_date, MAX(order_date) AS max_order_date ' +
      '  FROM `60_pntry_order` ' +
      ' WHERE pc_id = ?',
      [pcId]
    );
    const byStatus = await db.query(
      'SELECT ord_status, COUNT(*) AS n ' +
      '  FROM `60_pntry_order` ' +
      ' WHERE pc_id = ? ' +
      ' GROUP BY ord_status ' +
      ' ORDER BY n DESC',
      [pcId]
    );
    const sample = await db.query(
      'SELECT order_id, pc_id, loc_id, ord_status, ordr_type, order_date, created_at, dlvrd_on ' +
      '  FROM `60_pntry_order` ' +
      ' WHERE pc_id = ? ' +
      ' ORDER BY order_id DESC ' +
      ' LIMIT 3',
      [pcId]
    );
    return res.json({
      status: true,
      mode: 'live',
      data: {
        pc_id: pcId,
        summary: summary[0] || {},
        status_breakdown: byStatus.map(function (r) { return { ord_status: r.ord_status, n: Number(r.n) }; }),
        sample_rows: sample,
      },
    });
  } catch (err) {
    return res.status(502).json({ status: false, msg: 'inspect failed', detail: err && err.message });
  }
});

// --- 404 ---
app.use(function (req, res) {
  res.status(404).json({ status: false, msg: 'Route not found' });
});

// --- Boot ---
const PORT = Number(process.env.PORT || 4000);

function currentMode() {
  return String(process.env.BRIDGE_MODE || 'mock').toLowerCase() === 'live' ? 'live' : 'mock';
}

app.listen(PORT, function () {
  console.log('[bridge] Embassy pantry bridge up on :' + PORT + ' (mode=' + currentMode() + ')');
  if (currentMode() === 'live') {
    db.verifyConnection();
  }
  scheduleDailyFmSync();
});

// --- Daily Embassy -> FM hierarchy sync (worker) ---
// Opt-in via EMBASSY_SYNC_ENABLED=true so a bridge that's only serving the
// pantry widget never writes to FM by surprise. Fires once a day at
// EMBASSY_SYNC_AT (HH:MM, 24h, server-local; default 02:30), self-re-arming.
// Embassy locations -> FM facilities is opt-in (EMBASSY_SYNC_LOCATIONS=true) so
// an existing bridge never starts writing facilities by surprise.
function locationsSyncEnabled() {
  return String(process.env.EMBASSY_SYNC_LOCATIONS || '').toLowerCase() === 'true';
}

function scheduleDailyFmSync() {
  if (String(process.env.EMBASSY_SYNC_ENABLED || '').toLowerCase() !== 'true') {
    console.log('[bridge] daily FM sync OFF (set EMBASSY_SYNC_ENABLED=true to enable)');
    return;
  }
  fmDb.verifyConnection();
  const [hh, mm] = String(process.env.EMBASSY_SYNC_AT || '02:30').split(':');
  const hour = Math.min(23, Math.max(0, parseInt(hh, 10) || 2));
  const minute = Math.min(59, Math.max(0, parseInt(mm, 10) || 30));
  const orgId = Number(process.env.EMBASSY_ORG_ID || 13);
  const tenantId = Number(process.env.FM_TENANT_ID || 10);
  const pantryPcId = Number(process.env.EMBASSY_PANTRY_PC_ID || 0);
  const pantryDays = Number(process.env.EMBASSY_PANTRY_SYNC_DAYS || 90);

  function msUntil(h, m) {
    const now = new Date();
    const next = new Date(now);
    next.setHours(h, m, 0, 0);
    if (next <= now) next.setDate(next.getDate() + 1);
    return next.getTime() - now.getTime();
  }
  function arm() {
    // const delay = msUntil(hour, minute);
    const delay = 120000;
    console.log(`[bridge] next FM sync in ~${Math.round(delay / 60000)} min (daily ${String(hour).padStart(2,'0')}:${String(minute).padStart(2,'0')}, org ${orgId} -> tenant ${tenantId})`);
    setTimeout(async function tick() {
      try {
        // Hierarchy first so users can attach to freshly-synced organisations.
        const r = await importHierarchy.runImport({ orgId, tenantId, dryRun: false });
        console.log(
          `[bridge] daily FM sync (hierarchy): orgs(+${r.stats.organisations.inserted}/~${r.stats.organisations.updated}) ` +
          `customers(+${r.stats.customers.inserted}/~${r.stats.customers.updated}) ` +
          `sites(+${r.stats.sites.inserted}/~${r.stats.sites.updated}) ` +
          `blocks(+${r.stats.blocks.inserted}/~${r.stats.blocks.updated}) ` +
          `buildings(+${r.stats.buildings.inserted}/~${r.stats.buildings.updated}) ` +
          `floors(+${r.stats.floors.inserted}/~${r.stats.floors.updated}) skipped=${r.skipped.length}`
        );
        if (r.skipped.length) r.skipped.forEach((s) => console.warn('   [skip] ' + s));
      } catch (e) {
        console.error('[bridge] daily FM sync (hierarchy) FAILED:', e && e.message);
      }
      try {
        const u = await importUsers.runImport({ orgId, tenantId, dryRun: false });
        console.log(
          `[bridge] daily FM sync (users): fetched=${u.fetched} ` +
          `inserted=${u.stats.inserted} updated=${u.stats.updated} skipped=${u.stats.skipped}`
        );
        if (u.skipped.length) u.skipped.forEach((s) => console.warn('   [skip] ' + s));
      } catch (e) {
        console.error('[bridge] daily FM sync (users) FAILED:', e && e.message);
      }
      if (locationsSyncEnabled()) {
        try {
          // Embassy rooms -> FM facilities (after hierarchy: needs synced floors/sites).
          const l = await importLocations.runImport({ orgId, tenantId, dryRun: false });
          console.log(
            `[bridge] daily FM sync (locations): facilities(+${l.stats.inserted}/~${l.stats.updated}/-${l.stats.retired}) ` +
            `unchanged=${l.stats.unchanged} skipped=${l.skipped.length}`
          );
          if (l.skipped.length) l.skipped.forEach((s) => console.warn('   [skip] ' + s));
        } catch (e) {
          console.error('[bridge] daily FM sync (locations) FAILED:', e && e.message);
        }
      }
      try {
        // Pantry last: pantries attach to the sites/floors synced above.
        const p = await importPantry.runImport({ orgId, tenantId, dryRun: false });
        console.log(
          `[bridge] daily FM sync (pantry): pantries(+${p.stats.pantries.inserted}/~${p.stats.pantries.updated}) ` +
          `menu(+${p.stats.menuItems.inserted}/~${p.stats.menuItems.updated}/-${p.stats.menuItems.deactivated}) ` +
          `rooms(+${p.stats.locations.inserted}/~${p.stats.locations.updated}/-${p.stats.locations.deactivated}) skipped=${p.skipped.length}`
        );
        if (p.skipped.length) p.skipped.forEach((s) => console.warn('   [skip] ' + s));
      } catch (e) {
        console.error('[bridge] daily FM sync (pantry) FAILED:', e && e.message);
      }
      arm(); // re-arm for the next day regardless of outcome
    }, delay);
  }
  arm();
}

// --- Tiny date helpers (local-tz; the bridge is deployed in the DB's tz) ---
function pad2(n) { return (n < 10 ? '0' : '') + n; }

function todayIso() {
  const d = new Date();
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}

function normaliseIsoDate(input, fallback) {
  if (!input) return fallback;
  const s = String(input).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : fallback;
}

function isoDaysAgo(iso, days) {
  const parts = String(iso).split('-');
  const d = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
  d.setDate(d.getDate() - days);
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}
