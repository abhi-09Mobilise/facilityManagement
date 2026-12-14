// Sodexo org-hierarchy -> PMS masters importer (runs INSIDE the bridge).
//
// READS Sodexo via orgHierarchy.js (read-only; live or mock per BRIDGE_MODE),
// WRITES the PMS database via fmDb.js (FM_DB_* point at the PMS DB). Idempotent:
// every PMS row is keyed to its Sodexo source PK via
// (tenant_id, source_system='sodexo', source_ref) — PMS migration 048 — so a
// daily run UPSERTS instead of duplicating.
//
// PMS hierarchy (migrations 048/049): tenant -> organisation -> site -> building -> floor.
// Called once per Sodexo org_id (the bridge loops all discovered orgs into one
// PMS tenant). Mapping for a given org:
//   0_org_pl          -> organisations  (source_ref = pl_id)
//   0_org_pc          -> sites          (source_system 'sodexo_pc', source_ref = pc_id;
//                                        sites.pc_id = pc_id; organisation = its pl)
//   0_org_pc_block    -> lookup only: building.block_id -> block.pc_id -> PMS site
//   0_org_pc_building -> buildings      (source_ref = id; org comes via the site)
//   0_org_pc_floor    -> floors         (source_ref = id; site comes via the building)
//
// Sites use their own source_system ('sodexo_pc') because older runs keyed
// block-based sites as 'sodexo' + block id; the two id spaces must not mix.
//
// PMS column differences: status -> is_active on organisations / buildings /
// floors; sites have no status and a required address (new ones get ''); PMS
// floors have no layout image.

const fmDb = require('./fmDb');
const orgHierarchy = require('./orgHierarchy');
const { assertPmsSchema, detectActiveColumns } = require('./pmsSchema');

const SRC = 'sodexo';
const SITE_SRC = 'sodexo_pc';

function currentMode() {
  return String(process.env.BRIDGE_MODE || 'mock').toLowerCase() === 'live' ? 'live' : 'mock';
}
function slugify(s) {
  const b = String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
  return b || 'org';
}
const toActive = (s) => (Number(s) === 1 ? 1 : 0);
// PMS organisations.logo_url is VARCHAR(500), for a link
const logoUrl = (l) => (l && /^https?:\/\//i.test(String(l)) && String(l).length <= 500 ? String(l) : null);

async function findBySource(conn, table, tenantId, sourceRef, source = SRC) {
  const [rows] = await conn.execute(
    'SELECT id FROM `' + table + '` WHERE tenant_id = ? AND source_system = ? AND source_ref = ? LIMIT 1',
    [tenantId, source, sourceRef]
  );
  return rows.length ? rows[0].id : null;
}

async function upsertOrganisation(conn, tenantId, pl, stats, col) {
  const existing = await findBySource(conn, 'organisations', tenantId, pl.pl_id);
  if (existing) {
    await conn.execute('UPDATE `organisations` SET name = ?, logo_url = ?, `' + col + '` = ? WHERE id = ?',
      [pl.pl_name, logoUrl(pl.logo), toActive(pl.status), existing]);
    stats.organisations.updated++; return existing;
  }
  // 'default' is reserved for the tenant's own PMS organisation
  let slug = slugify(pl.pl_name);
  const [clash] = await conn.execute('SELECT id FROM `organisations` WHERE tenant_id = ? AND slug = ? LIMIT 1', [tenantId, slug]);
  if (clash.length || slug === 'default') slug = (slug + '-sdx-' + pl.pl_id).slice(0, 100);
  const [r] = await conn.execute(
    'INSERT INTO `organisations` (tenant_id, name, slug, logo_url, `' + col + '`, source_system, source_ref) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [tenantId, pl.pl_name, slug, logoUrl(pl.logo), toActive(pl.status), SRC, pl.pl_id]);
  stats.organisations.inserted++; return r.insertId;
}

async function upsertSite(conn, tenantId, pc, organisationId, stats) {
  // The Sodexo plant id (pc_id) is kept ONLY as source_ref (idempotency key) —
  // PMS `sites` has no native pc_id column.
  const existing = await findBySource(conn, 'sites', tenantId, pc.pc_id, SITE_SRC);
  if (existing) {
    // address / timezone / capacity etc. are PMS-managed; only the synced fields are refreshed
    await conn.execute('UPDATE `sites` SET organisation_id = ?, name = ?, updated_at = NOW() WHERE id = ?',
      [organisationId, pc.name, existing]);
    stats.sites.updated++; return existing;
  }
  const [r] = await conn.execute(
    "INSERT INTO `sites` (tenant_id, organisation_id, name, address, source_system, source_ref, created_at, updated_at) VALUES (?, ?, ?, '', ?, ?, NOW(), NOW())",
    [tenantId, organisationId, pc.name, SITE_SRC, pc.pc_id]);
  stats.sites.inserted++; return r.insertId;
}

async function upsertBuilding(conn, tenantId, b, siteId, stats, col) {
  const existing = await findBySource(conn, 'buildings', tenantId, b.id);
  if (existing) {
    await conn.execute('UPDATE `buildings` SET site_id = ?, name = ?, `' + col + '` = ? WHERE id = ?',
      [siteId, b.building_name, toActive(b.status), existing]);
    stats.buildings.updated++; return existing;
  }
  const [r] = await conn.execute(
    'INSERT INTO `buildings` (tenant_id, site_id, name, `' + col + '`, source_system, source_ref) VALUES (?, ?, ?, ?, ?, ?)',
    [tenantId, siteId, b.building_name, toActive(b.status), SRC, b.id]);
  stats.buildings.inserted++; return r.insertId;
}

async function upsertFloor(conn, tenantId, f, siteId, buildingId, stats, col) {
  const existing = await findBySource(conn, 'floors', tenantId, f.id);
  if (existing) {
    await conn.execute('UPDATE `floors` SET site_id = ?, building_id = ?, name = ?, `' + col + '` = ? WHERE id = ?',
      [siteId, buildingId, f.floor_name, toActive(f.status), existing]);
    stats.floors.updated++; return existing;
  }
  const [r] = await conn.execute(
    'INSERT INTO `floors` (tenant_id, site_id, building_id, name, `' + col + '`, source_system, source_ref) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [tenantId, siteId, buildingId, f.floor_name, toActive(f.status), SRC, f.id]);
  stats.floors.inserted++; return r.insertId;
}

/**
 * Pull the Sodexo hierarchy for `orgId` and upsert into PMS tenant `tenantId`.
 * dryRun rolls the transaction back (writes nothing). Returns a summary.
 */
async function runImport({ orgId = 13, tenantId = 10, dryRun = false } = {}) {
  const tree = currentMode() === 'mock'
    ? orgHierarchy.mockHierarchy(orgId)
    : await orgHierarchy.fetchHierarchyLive(orgId);

  const blockToPc = new Map(tree.blocks.map((b) => [b.id, b.pc_id]));
  const stats = {
    organisations: { inserted: 0, updated: 0 }, sites: { inserted: 0, updated: 0 },
    buildings: { inserted: 0, updated: 0 }, floors: { inserted: 0, updated: 0 },
  };
  const skipped = [];

  const conn = await fmDb.getConnection();
  try {
    await assertPmsSchema(conn);
    // Which "active" column each table actually has (is_active | status).
    const cols = await detectActiveColumns(conn);
    await conn.beginTransaction();

    const plToOrg = new Map();
    for (const pl of tree.organisations) plToOrg.set(pl.pl_id, await upsertOrganisation(conn, tenantId, pl, stats, cols.organisations));

    const pcToSite = new Map();
    for (const pc of tree.sites) {
      const pmsOrg = plToOrg.get(pc.pl_id);
      if (!pmsOrg) { skipped.push(`site pc ${pc.pc_id} (${pc.name}) — pl_id ${pc.pl_id} has no org in scope`); continue; }
      pcToSite.set(pc.pc_id, await upsertSite(conn, tenantId, pc, pmsOrg, stats));
    }

    const buildingToPms = new Map();
    const buildingToSite = new Map(); // building src id -> PMS site id (floors need both)
    for (const b of tree.buildings) {
      const pcId = blockToPc.get(b.block_id);
      const pmsSite = pcId != null ? pcToSite.get(pcId) : null;
      if (!pmsSite) { skipped.push(`building ${b.id} (${b.building_name}) — block ${b.block_id} has no synced pc (site)`); continue; }
      buildingToPms.set(b.id, await upsertBuilding(conn, tenantId, b, pmsSite, stats, cols.buildings));
      buildingToSite.set(b.id, pmsSite);
    }

    for (const f of tree.floors) {
      const pmsBuilding = buildingToPms.get(f.building_id);
      const pmsSite = buildingToSite.get(f.building_id);
      if (!pmsBuilding) {
        skipped.push(`floor ${f.id} (${f.floor_name}) — building_id ${f.building_id} not imported (trashed or out of org scope)`);
        continue;
      }
      await upsertFloor(conn, tenantId, f, pmsSite, pmsBuilding, stats, cols.floors);
    }

    if (dryRun) await conn.rollback();
    else await conn.commit();
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }

  return {
    orgId, tenantId, dryRun, mode: currentMode(),
    fetched: {
      organisations: tree.organisations.length, sites: tree.sites.length,
      buildings: tree.buildings.length, floors: tree.floors.length,
    },
    stats, skipped,
  };
}

module.exports = { runImport };
