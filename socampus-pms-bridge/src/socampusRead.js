// Socampus/FMS source reader (READ-ONLY).
//
// Reads the Socampus `fms_db` org hierarchy + users and returns a normalized
// shape the PMS importer upserts from. Because Socampus uses the SAME schema as
// FMS/PMS, the mapping is 1:1 (organisation -> organisation, site -> site, …) —
// no IFMS-style transform is needed.
//
// Source scope is always bounded by SOCAMPUS_TENANT_ID (the Socampus tenant PMS
// is entitled to). The bridge discovers every organisation in that tenant and
// loops them into the one PMS tenant (PMS_TENANT_ID).
//
// Socampus/FMS tables read here (all scoped by tenant_id):
//   organisations (id, tenant_id, name, logo_url, status)
//   sites         (id, tenant_id, organisation_id, name, status)
//   buildings     (id, tenant_id, organisation_id, site_id, name, status)
//   floors        (id, tenant_id, site_id, building_id, name, layout_image_url, status)
//   users         (id, tenant_id, organisation_id, email, name, lname, mobile,
//                  designation, status, is_approved, trash)

const db = require('./socampusDb');

// The Socampus tenant the bridge is entitled to read. Fixed per deployment, so
// (like the sodexo bridge's org_id) it's read from env rather than threaded
// through every call.
function srcTenant() {
  return parseInt(process.env.SOCAMPUS_TENANT_ID, 10) || 0;
}

// Discover every Socampus organisation id in the entitled tenant. READ-ONLY.
async function listOrgIds(tenantId = srcTenant()) {
  if (!tenantId) return [];
  const rows = await db.query(
    'SELECT id FROM `organisations` WHERE tenant_id = ? ORDER BY id',
    [tenantId]
  );
  return rows
    .map((r) => Number(r.id))
    .filter((n) => Number.isFinite(n) && n > 0);
}

// Mock discovery: two orgs are enough to exercise the multi-org loop.
function mockOrgIds() {
  return [101, 102];
}

// Fetch one Socampus org's full hierarchy, normalized. READ-ONLY.
async function fetchHierarchyLive(orgId) {
  const tenantId = srcTenant();
  const [orgRows, sites, buildings, floors] = await Promise.all([
    db.query(
      'SELECT id, name, logo_url, status FROM `organisations` WHERE id = ? AND tenant_id = ? LIMIT 1',
      [orgId, tenantId]
    ),
    db.query(
      'SELECT id, organisation_id, name, status FROM `sites` WHERE organisation_id = ? AND tenant_id = ? ORDER BY id',
      [orgId, tenantId]
    ),
    db.query(
      'SELECT id, organisation_id, site_id, name, status FROM `buildings` WHERE organisation_id = ? AND tenant_id = ? ORDER BY id',
      [orgId, tenantId]
    ),
    db.query(
      'SELECT f.id, f.site_id, f.building_id, f.name, f.layout_image_url, f.status ' +
      '  FROM `floors` f JOIN `sites` s ON s.id = f.site_id ' +
      ' WHERE s.organisation_id = ? AND f.tenant_id = ? ORDER BY f.id',
      [orgId, tenantId]
    ),
  ]);

  const o = orgRows[0] || null;
  return {
    org_id: Number(orgId),
    organisation: o ? {
      src_id: Number(o.id), name: o.name, logo: o.logo_url || null, status: Number(o.status),
    } : null,
    sites: sites.map((r) => ({
      src_id: Number(r.id), org_src_id: Number(r.organisation_id), name: r.name, status: Number(r.status),
    })),
    buildings: buildings.map((r) => ({
      src_id: Number(r.id), org_src_id: Number(r.organisation_id), site_src_id: Number(r.site_id),
      name: r.name, status: Number(r.status),
    })),
    floors: floors.map((r) => ({
      src_id: Number(r.id), site_src_id: Number(r.site_id), building_src_id: Number(r.building_id),
      name: r.name, layout_image_url: r.layout_image_url || null, status: Number(r.status),
    })),
  };
}

// Deterministic mock tree so BRIDGE_MODE=mock exercises the PMS importer wiring
// end-to-end without the Socampus DB. 1 org -> 2 sites -> 1 building each ->
// 2 floors. Matches mockUsers()' org ids.
function mockHierarchy(orgId) {
  const id = Number(orgId) || 101;
  return {
    org_id: id,
    organisation: { src_id: id, name: 'Socampus Org ' + id, logo: null, status: 1 },
    sites: [
      { src_id: id * 10 + 1, org_src_id: id, name: 'Campus A', status: 1 },
      { src_id: id * 10 + 2, org_src_id: id, name: 'Campus B', status: 1 },
    ],
    buildings: [
      { src_id: id * 100 + 1, org_src_id: id, site_src_id: id * 10 + 1, name: 'Tower 1', status: 1 },
      { src_id: id * 100 + 2, org_src_id: id, site_src_id: id * 10 + 2, name: 'Tower 2', status: 1 },
    ],
    floors: [
      { src_id: id * 1000 + 1, site_src_id: id * 10 + 1, building_src_id: id * 100 + 1, name: 'Ground', layout_image_url: null, status: 1 },
      { src_id: id * 1000 + 2, site_src_id: id * 10 + 1, building_src_id: id * 100 + 1, name: 'Level 1', layout_image_url: null, status: 1 },
      { src_id: id * 1000 + 3, site_src_id: id * 10 + 2, building_src_id: id * 100 + 2, name: 'Ground', layout_image_url: null, status: 1 },
    ],
  };
}

// Fetch the Socampus users for one org, normalized. READ-ONLY. Socampus stores
// plaintext name/email (unlike IFMS), so no decryption / name-derivation.
async function fetchUsersLive(orgId) {
  const tenantId = srcTenant();
  const rows = await db.query(
    'SELECT id, organisation_id, email, name, lname, mobile, designation, status, is_approved ' +
    '  FROM `users` ' +
    ' WHERE tenant_id = ? AND organisation_id = ? AND trash = 0 ' +
    ' ORDER BY id',
    [tenantId, orgId]
  );
  return rows.map((r) => ({
    id: Number(r.id),
    email: (r.email || '').toLowerCase().trim() || null,
    name: (r.name && String(r.name).trim()) || null,
    lname: (r.lname && String(r.lname).trim()) || null,
    mobile: r.mobile ? String(r.mobile).replace(/[^0-9+]/g, '').slice(0, 20) || null : null,
    designation: r.designation ? String(r.designation).slice(0, 80) : null,
    status: Number(r.status) === 1 ? 1 : 0,
    is_approved: String(r.is_approved) === '1' ? 1 : 0,
    org_src_id: Number(r.organisation_id),
  }));
}

// Small deterministic mock set (org_src_id matches mockHierarchy ids).
function mockUsers(orgId) {
  const id = Number(orgId) || 101;
  return [
    { id: id * 100 + 11, email: 'asha.rao@socampus.test', name: 'Asha', lname: 'Rao', mobile: '9000000001', designation: 'Manager',  status: 1, is_approved: 1, org_src_id: id },
    { id: id * 100 + 12, email: 'vikram.n@socampus.test', name: 'Vikram', lname: 'N', mobile: '9000000002', designation: 'Engineer', status: 1, is_approved: 1, org_src_id: id },
    { id: id * 100 + 13, email: '', name: 'No Email', lname: '', mobile: null, designation: null, status: 1, is_approved: 1, org_src_id: id },
  ];
}

module.exports = {
  srcTenant,
  listOrgIds, mockOrgIds,
  fetchHierarchyLive, mockHierarchy,
  fetchUsersLive, mockUsers,
};
