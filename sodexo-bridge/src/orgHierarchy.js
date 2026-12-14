// Sodexo org-hierarchy reader.
//
// SEPARATE from the pantry queries (queries.js) on purpose — this feeds the PMS
// masters import (organisations / sites / buildings / floors), not the pantry
// widget. READ-ONLY: only SELECTs, never writes to the Sodexo DB.
//
// Sodexo hierarchy (scoped by org_id — one call per org; the bridge discovers
// and loops every Sodexo org, see listOrgIds() below):
//   0_org (org_id)                     -> PMS tenant (fixed, not imported)
//   0_org_pl      (pl_id)              -> PMS organisations
//   0_org_pc      (pc_id, pl_id)       -> PMS sites (one site per plant / campus)
//   0_org_pc_block    (id, pc_id)      -> NOT a PMS level; used only to map a
//                                         building's block_id up to its pc (site)
//   0_org_pc_building (id, block_id)   -> PMS buildings
//   0_org_pc_floor    (id, building_id) -> PMS floors
//
// All lists are filtered to `org_id = ? AND trash = 0`. The PMS importer
// resolves parents from these via source_ref (the Sodexo PKs).

const db = require('./db');

// Sodexo encrypts some text with Laravel Crypt (base64 of {"iv":...}, so it
// starts with "eyJpdiI6"); never use ciphertext as a display name.
function looksEncrypted(v) { return typeof v === 'string' && /^eyJpdiI6/.test(v.trim()); }

// Plant name: pc_desc, unless it is encrypted or empty; then the plant code.
function plantName(r) {
  const desc = r.pc_desc && String(r.pc_desc).trim();
  if (desc && !looksEncrypted(desc)) return desc;
  return (r.pc_ext_id && String(r.pc_ext_id).trim()) || `Plant ${r.pc_id}`;
}

// Discover every Sodexo org_id that has importable data.
//
// We read DISTINCT org_id from `0_org_pl` (the profit-location table) rather
// than from `0_org` on purpose: it's exactly the set of orgs that have at
// least one location to sync, and it reuses a table whose schema the bridge
// already depends on — so no new assumption about `0_org`'s columns. An org
// with no pl rows would produce nothing anyway. READ-ONLY.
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

// Each query returns only the columns the PMS importer needs. trash=0 excludes
// soft-deleted rows; status is passed through for the importer to map.
async function fetchHierarchyLive(orgId) {
  const [organisations, sites, blocks, buildings, floors] = await Promise.all([
    db.query(
      'SELECT pl_id, pl_name, logo, status ' +
      '  FROM `0_org_pl` WHERE org_id = ? AND trash = 0 ORDER BY pl_id',
      [orgId]
    ),
    db.query(
      'SELECT pc_id, pl_id, pc_desc, pc_ext_id, status ' +
      '  FROM `0_org_pc` WHERE org_id = ? AND trash = 0 ORDER BY pc_id',
      [orgId]
    ),
    db.query(
      'SELECT id, pc_id ' +
      '  FROM `0_org_pc_block` WHERE org_id = ? AND trash = 0',
      [orgId]
    ),
    db.query(
      'SELECT id, block_id, building_name, status ' +
      '  FROM `0_org_pc_building` WHERE org_id = ? AND trash = 0 ORDER BY id',
      [orgId]
    ),
    db.query(
      'SELECT id, block_id, building_id, floor_name, floor_img, status ' +
      '  FROM `0_org_pc_floor` WHERE org_id = ? AND trash = 0 ORDER BY id',
      [orgId]
    ),
  ]);

  return {
    org_id: Number(orgId),
    organisations: organisations.map((r) => ({
      pl_id: Number(r.pl_id), pl_name: r.pl_name, logo: r.logo || null, status: Number(r.status),
    })),
    sites: sites.map((r) => ({
      pc_id: Number(r.pc_id), pl_id: Number(r.pl_id), name: plantName(r),
      pc_ext_id: r.pc_ext_id ? String(r.pc_ext_id).trim() : null, status: Number(r.status),
    })),
    blocks: blocks.map((r) => ({ id: Number(r.id), pc_id: Number(r.pc_id) })),
    buildings: buildings.map((r) => ({
      id: Number(r.id), block_id: Number(r.block_id), building_name: r.building_name, status: Number(r.status),
    })),
    floors: floors.map((r) => ({
      id: Number(r.id), block_id: Number(r.block_id), building_id: Number(r.building_id),
      floor_name: r.floor_name, floor_img: r.floor_img || null, status: Number(r.status),
    })),
  };
}

// Deterministic mock tree so BRIDGE_MODE=mock exercises the PMS importer wiring
// end-to-end without the Sodexo subnet. 2 orgs -> plants (sites) -> blocks
// (lookup only) -> buildings -> floors.
function mockHierarchy(orgId) {
  const organisations = [
    { pl_id: 101, pl_name: 'Sodexo TechVillage', logo: null, status: 1 },
    { pl_id: 102, pl_name: 'Sodexo GolfLinks',   logo: null, status: 1 },
  ];
  const sites = [
    { pc_id: 201, pl_id: 101, name: 'TechVillage Campus', pc_ext_id: 'TV01', status: 1 },
    { pc_id: 202, pl_id: 102, name: 'GolfLinks Campus',   pc_ext_id: 'GL01', status: 1 },
  ];
  const blocks = [
    { id: 301, pc_id: 201 },
    { id: 302, pc_id: 201 },
    { id: 303, pc_id: 202 },
  ];
  const buildings = [
    { id: 401, block_id: 301, building_name: 'Tower 1', status: 1 },
    { id: 402, block_id: 302, building_name: 'Tower 2', status: 1 },
    { id: 403, block_id: 303, building_name: 'Tower 1', status: 1 },
  ];
  const floors = [
    { id: 501, block_id: 301, building_id: 401, floor_name: 'Ground', floor_img: null, status: 1 },
    { id: 502, block_id: 301, building_id: 401, floor_name: 'Level 1', floor_img: null, status: 1 },
    { id: 503, block_id: 303, building_id: 403, floor_name: 'Ground', floor_img: null, status: 1 },
  ];
  return { org_id: Number(orgId) || 13, organisations, sites, blocks, buildings, floors };
}

module.exports = { listOrgIds, mockOrgIds, fetchHierarchyLive, mockHierarchy };
