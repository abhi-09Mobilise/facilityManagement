// Sodexo org-hierarchy -> FM masters importer (060 model; mirrors embassy-pantry-bridge).
//
// READS Sodexo via orgHierarchy.js (read-only; live or mock per BRIDGE_MODE),
// WRITES the FM database via fmDb.js. Idempotent: every FM row is keyed to its
// Sodexo source PK via (tenant_id, source_system='sodexo', source_ref) so a
// daily run UPSERTS instead of duplicating.
//
// Mapping (FM migration 060):
//   0_org             -> organisations  (source_ref = org_id)
//   0_org_pl          -> customers      (source_ref = pl_id)   "Customer master"
//   0_org_pc          -> sites          (source_ref = pc_id)   "Site" / profit center
//   0_org_pc_block    -> blocks         (source_ref = id)
//   0_org_pc_building -> buildings      (source_ref = id; block_id)
//   0_org_pc_floor    -> floors         (source_ref = id; block_id; floor_img -> layout_image_url)
//
// Before this change the sodexo bridge wrote pl -> organisations and keyed
// sites under source_system 'sodexo_pc'. A tenant still holding that layout
// must be converted once; this importer REFUSES to run on such a tenant (see
// legacyLayoutDetected) so a daily run never duplicates rows under the new keys.

const fmDb = require('./fmDb');
const orgHierarchy = require('./orgHierarchy');

const SRC = 'sodexo';
// Pre-060 sodexo sites were tagged with this source_system — used only by the
// legacy-layout guard to recognise a tenant that still needs converting.
const LEGACY_SITE_SRC = 'sodexo_pc';

function currentMode() {
  return String(process.env.BRIDGE_MODE || 'mock').toLowerCase() === 'live' ? 'live' : 'mock';
}
function slugify(s) {
  const b = String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 72);
  return b || 'org';
}
const fmStatus = (s) => (Number(s) === 1 ? 1 : 0);
// customers.logo_url is a link column; only accept an http(s) URL within length.
const logoUrl = (l) => (l && /^https?:\/\//i.test(String(l)) && String(l).length <= 500 ? String(l) : null);

async function findBySource(conn, table, tenantId, sourceRef) {
  const [rows] = await conn.execute(
    'SELECT id FROM `' + table + '` WHERE tenant_id = ? AND source_system = ? AND source_ref = ? LIMIT 1',
    [tenantId, SRC, sourceRef]
  );
  return rows.length ? rows[0].id : null;
}

// Pre-060 layout: sodexo sites tagged 'sodexo_pc' exist, but there are no 060
// blocks and no organisation keyed by org_id. Converting is a one-off job, not
// something a daily sync may do, so refuse to run and let the operator convert.
async function legacyLayoutDetected(conn, tenantId, orgId) {
  const [[s]] = await conn.execute(
    "SELECT COUNT(*) n FROM `sites` WHERE tenant_id = ? AND source_system = ? AND trash = 0", [tenantId, LEGACY_SITE_SRC]);
  const [[b]] = await conn.execute(
    "SELECT COUNT(*) n FROM `blocks` WHERE tenant_id = ? AND source_system = ?", [tenantId, SRC]);
  const [[o]] = await conn.execute(
    "SELECT COUNT(*) n FROM `organisations` WHERE tenant_id = ? AND source_system = ? AND source_ref = ?", [tenantId, SRC, orgId]);
  return Number(s.n) > 0 && Number(b.n) === 0 && Number(o.n) === 0;
}

async function upsertOrganisation(conn, tenantId, org, stats) {
  const existing = await findBySource(conn, 'organisations', tenantId, org.org_id);
  // Name: decrypted org_name when available, else keep what FM already has,
  // else the tenant's name (the Sodexo org IS the client).
  let name = org.org_name;
  if (!name) {
    const [t] = await conn.execute('SELECT name FROM `tenants` WHERE id = ? LIMIT 1', [tenantId]);
    name = (t[0] && t[0].name) || ('Organisation ' + org.org_id);
  }
  if (existing) {
    await conn.execute('UPDATE `organisations` SET name = COALESCE(?, name), status = ? WHERE id = ?',
      [org.org_name || null, fmStatus(org.status), existing]);
    stats.organisations.updated++; return existing;
  }
  let slug = slugify(name);
  const [clash] = await conn.execute('SELECT id FROM `organisations` WHERE tenant_id = ? AND slug = ? LIMIT 1', [tenantId, slug]);
  if (clash.length) slug = (slug + '-' + org.org_id).slice(0, 80);
  const [r] = await conn.execute(
    'INSERT INTO `organisations` (tenant_id, name, slug, status, source_system, source_ref) VALUES (?, ?, ?, ?, ?, ?)',
    [tenantId, name, slug, fmStatus(org.status), SRC, org.org_id]);
  stats.organisations.inserted++; return r.insertId;
}

async function upsertCustomer(conn, tenantId, organisationId, pl, stats) {
  const existing = await findBySource(conn, 'customers', tenantId, pl.pl_id);
  if (existing) {
    await conn.execute('UPDATE `customers` SET organisation_id = ?, name = ?, code = ?, logo_url = ?, status = ? WHERE id = ?',
      [organisationId, pl.pl_name, pl.pl_ext_id || null, logoUrl(pl.logo), fmStatus(pl.status), existing]);
    stats.customers.updated++; return existing;
  }
  const [r] = await conn.execute(
    'INSERT INTO `customers` (tenant_id, organisation_id, name, code, logo_url, status, source_system, source_ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [tenantId, organisationId, pl.pl_name, pl.pl_ext_id || null, logoUrl(pl.logo), fmStatus(pl.status), SRC, pl.pl_id]);
  stats.customers.inserted++; return r.insertId;
}

async function upsertSite(conn, tenantId, organisationId, customerId, pc, stats) {
  const existing = await findBySource(conn, 'sites', tenantId, pc.pc_id);
  if (existing) {
    // An encrypted name we could not decrypt must not clobber a better name an
    // admin typed in FM: only overwrite when we have a real name.
    const nameSql = pc.name_encrypted ? 'name' : '?';
    const params = pc.name_encrypted
      ? [organisationId, customerId, pc.pc_ext_id || null, fmStatus(pc.status), existing]
      : [organisationId, customerId, pc.name, pc.pc_ext_id || null, fmStatus(pc.status), existing];
    await conn.execute(
      'UPDATE `sites` SET organisation_id = ?, customer_id = ?, name = ' + nameSql + ', code = COALESCE(code, ?), status = ? WHERE id = ?',
      params);
    stats.sites.updated++; return existing;
  }
  const [r] = await conn.execute(
    'INSERT INTO `sites` (tenant_id, organisation_id, customer_id, name, code, status, source_system, source_ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [tenantId, organisationId, customerId, pc.name, pc.pc_ext_id || null, fmStatus(pc.status), SRC, pc.pc_id]);
  stats.sites.inserted++; return r.insertId;
}

async function upsertBlock(conn, tenantId, siteId, block, stats) {
  const existing = await findBySource(conn, 'blocks', tenantId, block.id);
  if (existing) {
    await conn.execute('UPDATE `blocks` SET site_id = ?, name = ?, status = ? WHERE id = ?',
      [siteId, block.block_name, fmStatus(block.status), existing]);
    stats.blocks.updated++; return existing;
  }
  const [r] = await conn.execute(
    'INSERT INTO `blocks` (tenant_id, site_id, name, status, source_system, source_ref) VALUES (?, ?, ?, ?, ?, ?)',
    [tenantId, siteId, block.block_name, fmStatus(block.status), SRC, block.id]);
  stats.blocks.inserted++; return r.insertId;
}

async function upsertBuilding(conn, tenantId, organisationId, siteId, blockId, b, stats) {
  const existing = await findBySource(conn, 'buildings', tenantId, b.id);
  if (existing) {
    await conn.execute('UPDATE `buildings` SET organisation_id = ?, site_id = ?, block_id = ?, name = ?, status = ? WHERE id = ?',
      [organisationId, siteId, blockId, b.building_name, fmStatus(b.status), existing]);
    stats.buildings.updated++; return existing;
  }
  const [r] = await conn.execute(
    'INSERT INTO `buildings` (tenant_id, organisation_id, site_id, block_id, name, status, source_system, source_ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [tenantId, organisationId, siteId, blockId, b.building_name, fmStatus(b.status), SRC, b.id]);
  stats.buildings.inserted++; return r.insertId;
}

async function upsertFloor(conn, tenantId, siteId, blockId, buildingId, f, stats) {
  const img = f.floor_img && String(f.floor_img).trim() ? String(f.floor_img) : null;
  const existing = await findBySource(conn, 'floors', tenantId, f.id);
  if (existing) {
    await conn.execute('UPDATE `floors` SET site_id = ?, block_id = ?, building_id = ?, name = ?, layout_image_url = ?, status = ? WHERE id = ?',
      [siteId, blockId, buildingId, f.floor_name, img, fmStatus(f.status), existing]);
    stats.floors.updated++; return existing;
  }
  const [r] = await conn.execute(
    'INSERT INTO `floors` (tenant_id, site_id, block_id, building_id, name, layout_image_url, status, source_system, source_ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [tenantId, siteId, blockId, buildingId, f.floor_name, img, fmStatus(f.status), SRC, f.id]);
  stats.floors.inserted++; return r.insertId;
}

/**
 * Pull the Sodexo hierarchy for `orgId` and upsert into FM tenant `tenantId`.
 * dryRun rolls the transaction back (writes nothing). Returns a summary.
 */
async function runImport({ orgId = 13, tenantId = 11, dryRun = false } = {}) {
  const tree = currentMode() === 'mock'
    ? orgHierarchy.mockHierarchy(orgId)
    : await orgHierarchy.fetchHierarchyLive(orgId);

  const stats = {
    organisations: { inserted: 0, updated: 0 }, customers: { inserted: 0, updated: 0 },
    sites: { inserted: 0, updated: 0 }, blocks: { inserted: 0, updated: 0 },
    buildings: { inserted: 0, updated: 0 }, floors: { inserted: 0, updated: 0 },
  };
  const skipped = [];

  const conn = await fmDb.getConnection();
  try {
    await conn.beginTransaction();

    if (await legacyLayoutDetected(conn, tenantId, orgId)) {
      throw new Error(
        'Tenant ' + tenantId + ' still has the pre-060 sodexo layout (pl = organisations, sites tagged sodexo_pc). ' +
        'Convert it once (re-tag/clean the old sodexo rows) before syncing in the 060 model, ' +
        'or the sync would duplicate organisations and sites under the new keys.');
    }

    const orgFm = await upsertOrganisation(conn, tenantId, tree.org, stats);

    const plToCustomer = new Map();
    for (const pl of tree.customers) plToCustomer.set(pl.pl_id, await upsertCustomer(conn, tenantId, orgFm, pl, stats));

    const pcToSite = new Map();
    for (const pc of tree.sites) {
      const customerId = plToCustomer.get(pc.pl_id) || null;
      if (!customerId) skipped.push(`site (pc ${pc.pc_id}, ${pc.name}) — pl_id ${pc.pl_id} not a synced customer; imported without customer`);
      pcToSite.set(pc.pc_id, await upsertSite(conn, tenantId, orgFm, customerId, pc, stats));
    }

    const blockToFm = new Map();
    for (const block of tree.blocks) {
      const siteId = pcToSite.get(block.pc_id);
      if (!siteId) { skipped.push(`block ${block.id} (${block.block_name}) — pc_id ${block.pc_id} not an imported site`); continue; }
      blockToFm.set(block.id, { id: await upsertBlock(conn, tenantId, siteId, block, stats), site_id: siteId });
    }

    const buildingToFm = new Map();
    for (const b of tree.buildings) {
      const blk = blockToFm.get(b.block_id) || null;
      const siteId = (blk && blk.site_id) || pcToSite.get(b.pc_id) || null;
      if (!siteId) { skipped.push(`building ${b.id} (${b.building_name}) — pc_id ${b.pc_id} / block_id ${b.block_id} not imported`); continue; }
      buildingToFm.set(b.id, { id: await upsertBuilding(conn, tenantId, orgFm, siteId, blk ? blk.id : null, b, stats), site_id: siteId, block_id: blk ? blk.id : null });
    }

    for (const f of tree.floors) {
      const bu = buildingToFm.get(f.building_id);
      if (!bu) { skipped.push(`floor ${f.id} (${f.floor_name}) — building_id ${f.building_id} not imported (trashed or out of scope)`); continue; }
      const blk = blockToFm.get(f.block_id) || null;
      await upsertFloor(conn, tenantId, bu.site_id, blk ? blk.id : bu.block_id, bu.id, f, stats);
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
      organisations: 1, customers: tree.customers.length, sites: tree.sites.length,
      blocks: tree.blocks.length, buildings: tree.buildings.length, floors: tree.floors.length,
    },
    names: { org: tree.org.org_name || '(tenant name)', encryptedSites: tree.sites.filter((s) => s.name_encrypted).length },
    stats, skipped,
  };
}

module.exports = { runImport, legacyLayoutDetected };
