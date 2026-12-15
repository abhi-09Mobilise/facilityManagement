// Sodexo org-hierarchy reader (060 model — mirrors embassy-pantry-bridge).
//
// FM hierarchy (migration 060):
//   tenant > organisation > customer > site > block > building > floor
//
// Sodexo IFMS source tables (same schema as Embassy's; Sodexo data):
//   0_org             -> FM organisations   (one per Sodexo org)
//   0_org_pl          -> FM customers       (Sodexo "Customer master")
//   0_org_pc          -> FM sites           (Sodexo "Site" / profit center)
//   0_org_pc_block    -> FM blocks
//   0_org_pc_building -> FM buildings       (block_id, pc_id)
//   0_org_pc_floor    -> FM floors          (block_id, building_id, pc_id; floor_img)
//
// Names: 0_org.org_name and some 0_org_pc.pc_desc may be Laravel-encrypted.
// This bridge carries no decryption key, so an encrypted value is treated as
// unreadable (null) and the row falls back to its active display name
// (0_org_pc_dsply_nme), then "Site <pc_ext_id>".
//
// All lists are filtered to `org_id = ? AND trash = 0`. READ-ONLY: only SELECTs,
// never writes to the Sodexo DB.

const db = require('./db');

// Ciphertext is base64 of a {"iv":...} JSON (starts with "eyJpdiI6"); never use
// it as a display value. With no key, encrypted == unreadable == null.
function looksEncrypted(v) { return typeof v === 'string' && /^eyJpdiI6/.test(v.trim()); }
function readable(v) {
  if (v == null) return null;
  const s = String(v).trim();
  if (!s || looksEncrypted(s)) return null;
  return s;
}

// Discover every Sodexo org_id that has importable data.
//
// We read DISTINCT org_id from `0_org_pl` (the profit-location table) rather
// than from `0_org` on purpose: it's exactly the set of orgs that have at
// least one location to sync, and it reuses a table whose schema the bridge
// already depends on. An org with no pl rows would produce nothing anyway.
// READ-ONLY.
async function listOrgIds() {
  const rows = await db.query(
    'SELECT DISTINCT org_id FROM `0_org_pl` WHERE trash = 0 ORDER BY org_id'
  );
  return rows
    .map((r) => Number(r.org_id))
    .filter((n) => Number.isFinite(n) && n > 0);
}

// Mock discovery: a single org is enough to exercise the multi-org loop end to
// end, since mockHierarchy() returns one fixed tree regardless of org_id.
function mockOrgIds() {
  return [13];
}

async function fetchHierarchyLive(orgId) {
  const [orgRows, customers, pcs, dsply, blocks, buildings, floors] = await Promise.all([
    db.query('SELECT org_id, org_name, org_ext_id, status FROM `0_org` WHERE org_id = ? LIMIT 1', [orgId]),
    db.query(
      'SELECT pl_id, pl_name, logo, pl_ext_id, status ' +
      '  FROM `0_org_pl` WHERE org_id = ? AND trash = 0 ORDER BY pl_id',
      [orgId]
    ),
    db.query(
      'SELECT pc_id, pl_id, pc_desc, pc_ext_id, status ' +
      '  FROM `0_org_pc` WHERE org_id = ? AND trash = 0 ORDER BY pc_id',
      [orgId]
    ),
    db.query(
      'SELECT d.pc_id, d.dsply_nme ' +
      '  FROM `0_org_pc_dsply_nme` d ' +
      '  JOIN `0_org_pc` pc ON pc.pc_id = d.pc_id AND pc.org_id = ? ' +
      ' WHERE d.status = 1 AND d.trash = 0 ORDER BY d.pc_id, d.id',
      [orgId]
    ),
    db.query(
      'SELECT id, pc_id, block_name, status ' +
      '  FROM `0_org_pc_block` WHERE org_id = ? AND trash = 0 ORDER BY id',
      [orgId]
    ),
    db.query(
      'SELECT id, pc_id, block_id, building_name, status ' +
      '  FROM `0_org_pc_building` WHERE org_id = ? AND trash = 0 ORDER BY id',
      [orgId]
    ),
    db.query(
      'SELECT id, pc_id, block_id, building_id, floor_name, floor_img, status ' +
      '  FROM `0_org_pc_floor` WHERE org_id = ? AND trash = 0 ORDER BY id',
      [orgId]
    ),
  ]);

  // Latest active display name per site (pc).
  const displayName = new Map();
  for (const d of dsply) {
    const n = String(d.dsply_nme || '').trim();
    if (n) displayName.set(Number(d.pc_id), n);
  }

  const o = orgRows[0] || null;
  const org = {
    org_id: Number(orgId),
    org_name: o ? readable(o.org_name) : null,   // null when encrypted (no key)
    org_ext_id: o && o.org_ext_id ? String(o.org_ext_id) : null,
    status: o ? Number(o.status) : 1,
  };

  return {
    org_id: Number(orgId),
    org,
    customers: customers.map((r) => ({
      pl_id: Number(r.pl_id), pl_name: readable(r.pl_name) || ('Customer ' + r.pl_id),
      logo: r.logo || null, pl_ext_id: r.pl_ext_id ? String(r.pl_ext_id) : null, status: Number(r.status),
    })),
    sites: pcs.map((r) => {
      const pcId = Number(r.pc_id);
      // Official name first (pc_desc, when readable); the active display name
      // only when that is unreadable; else a stable placeholder.
      const plain = readable(r.pc_desc);
      const name = plain || displayName.get(pcId) || ('Site ' + (r.pc_ext_id || pcId));
      return {
        pc_id: pcId, pl_id: Number(r.pl_id), name: name.slice(0, 180),
        pc_ext_id: r.pc_ext_id ? String(r.pc_ext_id) : null, status: Number(r.status),
        name_encrypted: !plain && looksEncrypted(r.pc_desc),
      };
    }),
    blocks: blocks.map((r) => ({
      id: Number(r.id), pc_id: Number(r.pc_id), block_name: String(r.block_name || '').trim() || ('Block ' + r.id), status: Number(r.status),
    })),
    buildings: buildings.map((r) => ({
      id: Number(r.id), pc_id: Number(r.pc_id), block_id: Number(r.block_id),
      building_name: String(r.building_name || '').trim() || ('Building ' + r.id), status: Number(r.status),
    })),
    floors: floors.map((r) => ({
      id: Number(r.id), pc_id: Number(r.pc_id), block_id: Number(r.block_id), building_id: Number(r.building_id),
      floor_name: String(r.floor_name || '').trim() || ('Floor ' + r.id), floor_img: r.floor_img || null, status: Number(r.status),
    })),
  };
}

// Deterministic mock tree so BRIDGE_MODE=mock exercises the FM importer wiring
// end-to-end without the Sodexo subnet:
//   1 org -> 2 customers -> 1 site each -> blocks -> buildings -> floors.
function mockHierarchy(orgId) {
  const org = { org_id: Number(orgId) || 13, org_name: 'Sodexo (mock)', org_ext_id: null, status: 1 };
  const customers = [
    { pl_id: 101, pl_name: 'Sodexo TechVillage', logo: null, pl_ext_id: null, status: 1 },
    { pl_id: 102, pl_name: 'Sodexo GolfLinks',   logo: null, pl_ext_id: null, status: 1 },
  ];
  const sites = [
    { pc_id: 201, pl_id: 101, name: 'TechVillage Campus', pc_ext_id: 'TV01', status: 1, name_encrypted: false },
    { pc_id: 202, pl_id: 102, name: 'GolfLinks Campus',   pc_ext_id: 'GL01', status: 1, name_encrypted: false },
  ];
  const blocks = [
    { id: 301, pc_id: 201, block_name: 'TechVillage Block A', status: 1 },
    { id: 302, pc_id: 201, block_name: 'TechVillage Block B', status: 1 },
    { id: 303, pc_id: 202, block_name: 'GolfLinks Block A',   status: 1 },
  ];
  const buildings = [
    { id: 401, pc_id: 201, block_id: 301, building_name: 'Tower 1', status: 1 },
    { id: 402, pc_id: 201, block_id: 302, building_name: 'Tower 2', status: 1 },
    { id: 403, pc_id: 202, block_id: 303, building_name: 'Tower 1', status: 1 },
  ];
  const floors = [
    { id: 501, pc_id: 201, block_id: 301, building_id: 401, floor_name: 'Ground',  floor_img: null, status: 1 },
    { id: 502, pc_id: 201, block_id: 301, building_id: 401, floor_name: 'Level 1', floor_img: null, status: 1 },
    { id: 503, pc_id: 202, block_id: 303, building_id: 403, floor_name: 'Ground',  floor_img: null, status: 1 },
  ];
  return { org_id: org.org_id, org, customers, sites, blocks, buildings, floors };
}

module.exports = { listOrgIds, mockOrgIds, fetchHierarchyLive, mockHierarchy };
