// Socampus -> PMS Bridge — HTTP service.
//
// Reads the Socampus/FMS database (read-only) and syncs its org hierarchy +
// users into the PMS database. Mirror of sodexo-bridge, pointed the other way.
//
// Two run modes:
//   BRIDGE_MODE=mock → canned data, no DB touched (dev / PMS-side wiring tests)
//   BRIDGE_MODE=live → read the real Socampus MySQL and write the real PMS MySQL
//
// Endpoints (all require X-Bridge-Secret except /health):
//   GET  /health                         — mode + uptime (open)
//   GET  /org/list                       — org_ids a run would process (read-only)
//   GET  /org/hierarchy?org_id=          — one org's normalized tree (read-only)
//   POST /org/import?[org_id=][&dry_run=1][&only=hierarchy|users]
//                                         — WRITE: upsert into PMS

// Load THIS bridge's .env by absolute path (…/socampus-pms-bridge/.env), not the
// current working directory — so it works no matter where pm2/systemd launches
// the process from.
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

const express = require('express');
const cors = require('cors');

const socampusDb = require('./socampusDb');            // Socampus read pool
const pmsDb = require('./pmsDb');                       // PMS write pool
const socampusRead = require('./socampusRead');         // masters read (org/site/building/floor)
const importHierarchy = require('./importHierarchy');   // Socampus -> PMS upsert worker
const importUsers = require('./importUsers');           // Socampus users -> PMS users
const { resolveOrgIds } = require('./orgScope');        // which org_ids to sync (pinned or discovered)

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
// Every request must carry X-Bridge-Secret matching BRIDGE_SECRET. The health
// probe is open so uptime checks don't need the secret.
app.use(function sharedSecret(req, res, next) {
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

// --- Org discovery (read-only) ---
// GET /org/list -> the org_ids the daily sync would process (pinned single, or
// every org discovered in the entitled Socampus tenant).
app.get('/org/list', async function (req, res) {
  try {
    const orgIds = await resolveOrgIds();
    const pinned = parseInt(process.env.SOCAMPUS_ORG_ID, 10);
    return res.json({
      status: true,
      data: {
        mode: currentMode(),
        source_tenant: socampusRead.srcTenant(),
        source: Number.isFinite(pinned) && pinned > 0 ? 'pinned (SOCAMPUS_ORG_ID)' : 'discovered (organisations)',
        count: orgIds.length,
        org_ids: orgIds,
      },
    });
  } catch (err) {
    console.error('[socampus-pms-bridge] org/list failed:', err && err.message);
    return res.status(502).json({ status: false, msg: 'Socampus org discovery failed', detail: err && err.message });
  }
});

// --- Org-hierarchy read (masters import source) ---
// GET /org/hierarchy?org_id=<socampus org id>  — READ-ONLY normalized tree.
app.get('/org/hierarchy', async function (req, res) {
  const orgId = parseInt(req.query.org_id, 10);
  if (!Number.isFinite(orgId) || orgId <= 0) {
    return res.status(400).json({ status: false, msg: 'org_id is required' });
  }
  try {
    const data = currentMode() === 'mock'
      ? socampusRead.mockHierarchy(orgId)
      : await socampusRead.fetchHierarchyLive(orgId);
    return res.json({ status: true, data });
  } catch (err) {
    console.error('[socampus-pms-bridge] org/hierarchy failed:', err && err.message);
    return res.status(502).json({ status: false, msg: 'Socampus org-hierarchy read failed', detail: err && err.message });
  }
});

// --- Org-hierarchy + users import (manual trigger for the daily PMS sync) ---
// POST /org/import?[tenant_id=][&org_id=][&dry_run=1][&only=hierarchy|users]
// WRITES to the PMS DB (upsert). Default scope = ALL discovered Socampus orgs in
// the entitled tenant, into one PMS tenant; pass ?org_id= to target a single org.
app.post('/org/import', async function (req, res) {
  const tenantId = parseInt(req.query.tenant_id || process.env.PMS_TENANT_ID || '0', 10);
  const dryRun = String(req.query.dry_run || '') === '1';
  const only = String(req.query.only || '').toLowerCase();
  if (!Number.isFinite(tenantId) || tenantId <= 0) {
    return res.status(400).json({ status: false, msg: 'PMS tenant_id is required (set PMS_TENANT_ID or pass ?tenant_id=)' });
  }
  try {
    const single = parseInt(req.query.org_id, 10);
    const orgIds = Number.isFinite(single) && single > 0 ? [single] : await resolveOrgIds();
    const data = await runImportSweep({ orgIds, tenantId, dryRun, only });
    return res.json({ status: true, data });
  } catch (err) {
    console.error('[socampus-pms-bridge] org/import failed:', err && err.message);
    return res.status(502).json({ status: false, msg: 'Socampus->PMS import failed', detail: err && err.message });
  }
});

// --- 404 ---
app.use(function (req, res) {
  res.status(404).json({ status: false, msg: 'Route not found' });
});

// --- Boot ---
const PORT = Number(process.env.PORT || 4003);

function currentMode() {
  return String(process.env.BRIDGE_MODE || 'mock').toLowerCase() === 'live' ? 'live' : 'mock';
}

// Run hierarchy and/or users across many orgs into ONE PMS tenant. Hierarchy for
// every org first (so users can attach to freshly-synced organisations), then
// users for every org. Idempotent per org (upsert on source keys), so the whole
// sweep is safe to re-run daily.
async function runImportSweep({ orgIds, tenantId, dryRun = false, only = '' }) {
  const result = { tenantId, orgIds, dryRun, hierarchy: null, users: null };

  if (only !== 'users') {
    const perOrg = [];
    const totals = {
      organisations: { inserted: 0, updated: 0 }, sites: { inserted: 0, updated: 0 },
      buildings: { inserted: 0, updated: 0 }, floors: { inserted: 0, updated: 0 }, skipped: 0,
    };
    for (const orgId of orgIds) {
      const r = await importHierarchy.runImport({ orgId, tenantId, dryRun });
      perOrg.push({ orgId, ...r });
      for (const k of ['organisations', 'sites', 'buildings', 'floors']) {
        totals[k].inserted += r.stats[k].inserted;
        totals[k].updated += r.stats[k].updated;
      }
      totals.skipped += r.skipped.length;
    }
    result.hierarchy = { totals, perOrg };
  }

  if (only !== 'hierarchy') {
    const perOrg = [];
    const totals = { fetched: 0, inserted: 0, updated: 0, skipped: 0 };
    for (const orgId of orgIds) {
      const u = await importUsers.runImport({ orgId, tenantId, dryRun });
      perOrg.push({ orgId, ...u });
      totals.fetched += u.fetched;
      totals.inserted += u.stats.inserted;
      totals.updated += u.stats.updated;
      totals.skipped += u.stats.skipped;
    }
    result.users = { totals, perOrg };
  }

  return result;
}

app.listen(PORT, function () {
  console.log('[socampus-pms-bridge] Socampus -> PMS bridge up on :' + PORT + ' (mode=' + currentMode() + ')');
  if (currentMode() === 'live') {
    socampusDb.verifyConnection();
  }
  scheduleDailySync();
});

// --- Daily Socampus -> PMS sync (worker) ---
// Opt-in via SYNC_ENABLED=true. Fires once a day at SYNC_AT (HH:MM, 24h,
// server-local; default 03:00), self-re-arming.
function scheduleDailySync() {
  if (String(process.env.SYNC_ENABLED || '').toLowerCase() !== 'true') {
    console.log('[socampus-pms-bridge] daily sync OFF (set SYNC_ENABLED=true to enable)');
    return;
  }
  pmsDb.verifyConnection();
  const [hh, mm] = String(process.env.SYNC_AT || '03:00').split(':');
  const hour = Math.min(23, Math.max(0, parseInt(hh, 10) || 3));
  const minute = Math.min(59, Math.max(0, parseInt(mm, 10) || 0));
  const tenantId = Number(process.env.PMS_TENANT_ID || 0);

  function msUntil(h, m) {
    const now = new Date();
    const next = new Date(now);
    next.setHours(h, m, 0, 0);
    if (next <= now) next.setDate(next.getDate() + 1);
    return next.getTime() - now.getTime();
  }
  function arm() {
    const delay = msUntil(hour, minute);
    console.log(`[socampus-pms-bridge] next PMS sync in ~${Math.round(delay / 60000)} min (daily ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')} -> PMS tenant ${tenantId})`);
    setTimeout(async function tick() {
      if (!tenantId) {
        console.error('[socampus-pms-bridge] daily sync SKIPPED: PMS_TENANT_ID is not set');
        return arm();
      }
      // Resolve the org list fresh each run so orgs added in Socampus are picked
      // up automatically. Hierarchy + users for every org, all into one tenant.
      let orgIds = [];
      try {
        orgIds = await resolveOrgIds();
        console.log(`[socampus-pms-bridge] daily sync: ${orgIds.length} org(s) -> PMS tenant ${tenantId} [${orgIds.join(', ')}]`);
      } catch (e) {
        console.error('[socampus-pms-bridge] daily sync: org discovery FAILED:', e && e.message);
      }
      try {
        const sweep = await runImportSweep({ orgIds, tenantId, dryRun: false, only: 'hierarchy' });
        const h = sweep.hierarchy.totals;
        console.log(
          `[socampus-pms-bridge] daily sync (hierarchy): orgs(+${h.organisations.inserted}/~${h.organisations.updated}) ` +
          `sites(+${h.sites.inserted}/~${h.sites.updated}) buildings(+${h.buildings.inserted}/~${h.buildings.updated}) ` +
          `floors(+${h.floors.inserted}/~${h.floors.updated}) skipped=${h.skipped}`
        );
        sweep.hierarchy.perOrg.forEach((r) => r.skipped.forEach((s) => console.warn(`   [skip org ${r.orgId}] ` + s)));
      } catch (e) {
        console.error('[socampus-pms-bridge] daily sync (hierarchy) FAILED:', e && e.message);
      }
      try {
        const sweep = await runImportSweep({ orgIds, tenantId, dryRun: false, only: 'users' });
        const u = sweep.users.totals;
        console.log(
          `[socampus-pms-bridge] daily sync (users): fetched=${u.fetched} ` +
          `inserted=${u.inserted} updated=${u.updated} skipped=${u.skipped}`
        );
        sweep.users.perOrg.forEach((r) => r.skipped.forEach((s) => console.warn(`   [skip org ${r.orgId}] ` + s)));
      } catch (e) {
        console.error('[socampus-pms-bridge] daily sync (users) FAILED:', e && e.message);
      }
      arm(); // re-arm for the next day regardless of outcome
    }, delay);
  }
  arm();
}
