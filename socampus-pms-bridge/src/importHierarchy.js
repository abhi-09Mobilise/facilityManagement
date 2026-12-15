// Socampus org-hierarchy -> PMS masters importer (runs INSIDE the bridge).
//
// READS Socampus via socampusRead.js (read-only; live or mock per BRIDGE_MODE),
// WRITES the PMS database via pmsDb.js. Idempotent: every PMS row is keyed to
// its Socampus source id via (tenant_id, source_system='socampus', source_ref)
// — the same convention FMS migration 051 added — so a daily run UPSERTS
// instead of duplicating.
//
// Called once per Socampus org_id (the bridge loops all discovered orgs into
// one PMS tenant). Mapping for a given org (1:1, same schema both sides):
//   organisations -> organisations (source_ref = Socampus organisations.id)
//   sites         -> sites         (source_ref = Socampus sites.id)
//   buildings     -> buildings     (source_ref = Socampus buildings.id)
//   floors        -> floors        (source_ref = Socampus floors.id)

const pmsDb = require('./pmsDb');
const socampusRead = require('./socampusRead');

const SRC = 'socampus';

function currentMode() {
  return String(process.env.BRIDGE_MODE || 'mock').toLowerCase() === 'live' ? 'live' : 'mock';
}
function slugify(s) {
  const b = String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 72);
  return b || 'org';
}
const toStatus = (s) => (Number(s) === 1 ? 1 : 0);

async function findBySource(conn, table, tenantId, sourceRef) {
  const [rows] = await conn.execute(
    'SELECT id FROM `' + table + '` WHERE tenant_id = ? AND source_system = ? AND source_ref = ? LIMIT 1',
    [tenantId, SRC, sourceRef]
  );
  return rows.length ? rows[0].id : null;
}

async function upsertOrganisation(conn, tenantId, org, stats) {
  const existing = await findBySource(conn, 'organisations', tenantId, org.src_id);
  if (existing) {
    await conn.execute('UPDATE `organisations` SET name = ?, logo_url = ?, status = ? WHERE id = ?',
      [org.name, org.logo || null, toStatus(org.status), existing]);
    stats.organisations.updated++; return existing;
  }
  let slug = slugify(org.name);
  const [clash] = await conn.execute('SELECT id FROM `organisations` WHERE tenant_id = ? AND slug = ? LIMIT 1', [tenantId, slug]);
  if (clash.length) slug = (slug + '-' + org.src_id).slice(0, 80);
  const [r] = await conn.execute(
    'INSERT INTO `organisations` (tenant_id, name, slug, logo_url, status, source_system, source_ref) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [tenantId, org.name, slug, org.logo || null, toStatus(org.status), SRC, org.src_id]);
  stats.organisations.inserted++; return r.insertId;
}

async function upsertSite(conn, tenantId, site, organisationId, stats) {
  const existing = await findBySource(conn, 'sites', tenantId, site.src_id);
  if (existing) {
    await conn.execute('UPDATE `sites` SET organisation_id = ?, name = ?, status = ? WHERE id = ?',
      [organisationId, site.name, toStatus(site.status), existing]);
    stats.sites.updated++; return existing;
  }
  const [r] = await conn.execute(
    'INSERT INTO `sites` (tenant_id, organisation_id, name, status, source_system, source_ref) VALUES (?, ?, ?, ?, ?, ?)',
    [tenantId, organisationId, site.name, toStatus(site.status), SRC, site.src_id]);
  stats.sites.inserted++; return r.insertId;
}

async function upsertBuilding(conn, tenantId, b, organisationId, siteId, stats) {
  const existing = await findBySource(conn, 'buildings', tenantId, b.src_id);
  if (existing) {
    await conn.execute('UPDATE `buildings` SET organisation_id = ?, site_id = ?, name = ?, status = ? WHERE id = ?',
      [organisationId, siteId, b.name, toStatus(b.status), existing]);
    stats.buildings.updated++; return existing;
  }
  const [r] = await conn.execute(
    'INSERT INTO `buildings` (tenant_id, organisation_id, site_id, name, status, source_system, source_ref) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [tenantId, organisationId, siteId, b.name, toStatus(b.status), SRC, b.src_id]);
  stats.buildings.inserted++; return r.insertId;
}

async function upsertFloor(conn, tenantId, f, siteId, buildingId, stats) {
  const img = f.layout_image_url && String(f.layout_image_url).trim() ? String(f.layout_image_url) : null;
  const existing = await findBySource(conn, 'floors', tenantId, f.src_id);
  if (existing) {
    await conn.execute('UPDATE `floors` SET site_id = ?, building_id = ?, name = ?, layout_image_url = ?, status = ? WHERE id = ?',
      [siteId, buildingId, f.name, img, toStatus(f.status), existing]);
    stats.floors.updated++; return existing;
  }
  const [r] = await conn.execute(
    'INSERT INTO `floors` (tenant_id, site_id, building_id, name, layout_image_url, status, source_system, source_ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [tenantId, siteId, buildingId, f.name, img, toStatus(f.status), SRC, f.src_id]);
  stats.floors.inserted++; return r.insertId;
}

/**
 * Pull one Socampus org's hierarchy and upsert into PMS tenant `tenantId`.
 * dryRun rolls the transaction back (writes nothing). Returns a summary.
 */
async function runImport({ orgId, tenantId, dryRun = false } = {}) {
  const tree = currentMode() === 'mock'
    ? socampusRead.mockHierarchy(orgId)
    : await socampusRead.fetchHierarchyLive(orgId);

  const stats = {
    organisations: { inserted: 0, updated: 0 }, sites: { inserted: 0, updated: 0 },
    buildings: { inserted: 0, updated: 0 }, floors: { inserted: 0, updated: 0 },
  };
  const skipped = [];
  const fetched = {
    organisations: tree.organisation ? 1 : 0, sites: tree.sites.length,
    buildings: tree.buildings.length, floors: tree.floors.length,
  };

  if (!tree.organisation) {
    skipped.push(`org ${orgId} — not found in Socampus tenant ${socampusRead.srcTenant()}`);
    return { orgId, tenantId, dryRun, mode: currentMode(), fetched, stats, skipped };
  }

  const conn = await pmsDb.getConnection();
  try {
    await conn.beginTransaction();

    const pmsOrgId = await upsertOrganisation(conn, tenantId, tree.organisation, stats);

    const siteSrcToPms = new Map();
    for (const s of tree.sites) {
      siteSrcToPms.set(s.src_id, await upsertSite(conn, tenantId, s, pmsOrgId, stats));
    }

    const buildingSrcToPms = new Map();
    for (const b of tree.buildings) {
      const pmsSite = siteSrcToPms.get(b.site_src_id);
      if (!pmsSite) { skipped.push(`building ${b.src_id} (${b.name}) — site ${b.site_src_id} not imported`); continue; }
      buildingSrcToPms.set(b.src_id, await upsertBuilding(conn, tenantId, b, pmsOrgId, pmsSite, stats));
    }

    for (const f of tree.floors) {
      const pmsSite = siteSrcToPms.get(f.site_src_id);
      const pmsBuilding = buildingSrcToPms.get(f.building_src_id);
      if (!pmsSite || !pmsBuilding) {
        const missing = [!pmsSite ? `site ${f.site_src_id}` : null, !pmsBuilding ? `building ${f.building_src_id}` : null].filter(Boolean).join(' + ');
        skipped.push(`floor ${f.src_id} (${f.name}) — unresolved parent: ${missing}`);
        continue;
      }
      await upsertFloor(conn, tenantId, f, pmsSite, pmsBuilding, stats);
    }

    if (dryRun) await conn.rollback();
    else await conn.commit();
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }

  return { orgId, tenantId, dryRun, mode: currentMode(), fetched, stats, skipped };
}

module.exports = { runImport };
