// Embassy locations -> FM facilities importer (runs INSIDE the bridge).
//
// READS Embassy `0_org_pc_locations` (read-only; live or mock per BRIDGE_MODE)
// and WRITES FM `facilities` via fmDb.js. Idempotent: keyed on
// (tenant_id, source_system = 'embassy', source_ref = 0_org_pc_locations.id),
// FM migration 061, so a daily run UPSERTS instead of duplicating.
//
// Scope: every non-trashed location of the org that is NOT itself a pantry
// (is_pntry = 1 rows are synced by importPantry.js into `pantries`).
//
// booking_owner (who takes bookings for the room):
//   'fms'     Embassy flagged the room for FMS -> active, bookable in FM.
//   'embassy' room stays with Embassy -> the FM row is active and listed like
//             any other (bookers see it greyed "Booked via Embassy"), pantry
//             orders can point at it, but FM never books it.
//   The flag is Embassy's `0_org_pc_locations.is_fms_booking` ("Book via FMS ?"
//   on Embassy's Location screen, default 0). Until Embassy's migration adds
//   that column, EVERY room is imported as 'embassy': nothing becomes bookable
//   in FM by guesswork, and the result says flagPresent: false.
//
// Ownership after the first insert (what later runs may touch):
//   sync-owned : site_id, floor_id, trash, source_name, booking_owner
//   admin-owned: type, capacity, image_url, layout_json, description, rules,
//                approver, hours, public_listed  -> NEVER written again
//   name       : follows Embassy only while facilities.name == source_name
//                (an admin rename wins and is kept)
//   status     : admin-owned (the first insert copies Embassy's status); an
//                ownership flip changes booking_owner only
//   trash      : Embassy trashed / un-listed the room -> trash = 1 (never
//                DELETE, bookings keep their FK); it comes back -> trash = 0

const db = require('./db');
const fmDb = require('./fmDb');

const SRC = 'embassy';

function currentMode() {
  return String(process.env.BRIDGE_MODE || 'mock').toLowerCase() === 'live' ? 'live' : 'mock';
}
const fmStatus = (s) => (Number(s) === 1 ? 1 : 0);
function clip(s, n, fallback) {
  const t = String(s == null ? '' : s).trim();
  return (t || fallback || '').slice(0, n);
}
// Column on 0_org_pc_locations that says "FMS takes the bookings". Fixed name,
// agreed with Embassy; added there by their migration
// 2026_12_15_100000_add_is_fms_booking_to_0_org_pc_locations.
const FLAG_COLUMN = 'is_fms_booking';

async function embassyHasFlagColumn() {
  const rows = await db.query(
    'SELECT COUNT(*) AS n FROM information_schema.COLUMNS ' +
    " WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '0_org_pc_locations' AND COLUMN_NAME = ?",
    [FLAG_COLUMN]
  );
  return Number(rows[0] && rows[0].n) > 0;
}

// ---------------------------------------------------------------------------
// Embassy reads
// ---------------------------------------------------------------------------

async function fetchLocationsLive(orgId) {
  const flagPresent = await embassyHasFlagColumn();
  const rows = await db.query(
    'SELECT l.id, l.pc_id, l.block_id, l.building_id, l.floor_id, l.location_desc, l.location_description, ' +
    '       ' + (flagPresent ? 'l.`' + FLAG_COLUMN + '`' : '0') + ' AS fms_books, l.meal_seat_occupancy, l.status ' +
    '  FROM `0_org_pc_locations` l ' +
    '  JOIN `0_org_pc` pc ON pc.pc_id = l.pc_id AND pc.org_id = ? AND pc.trash = 0 ' +
    ' WHERE l.trash = 0 AND l.is_pntry = 0 ' +
    ' ORDER BY l.id',
    [orgId]
  );
  const locations = rows.map((r) => ({
    id: Number(r.id),
    pc_id: Number(r.pc_id) || null,
    block_id: Number(r.block_id) || null,
    building_id: Number(r.building_id) || null,
    floor_id: Number(r.floor_id) || null,
    name: clip(r.location_desc, 180, 'Location ' + r.id),
    description: clip(r.location_description, 2000, '') || null,
    owner: Number(r.fms_books) === 1 ? 'fms' : 'embassy',
    seats: Math.max(0, Number(r.meal_seat_occupancy) || 0),
    status: Number(r.status),
  }));
  return { flagPresent, locations };
}

// Mock (BRIDGE_MODE=mock): ids line up with orgHierarchy.mockHierarchy /
// importPantry.mockPantryData so the FM wiring runs without the Embassy subnet.
function mockLocations() {
  return [
    { id: 9201, pc_id: 201, block_id: 301, building_id: 401, floor_id: 501, name: 'Meeting Room 1', description: null, owner: 'fms',     seats: 8,  status: 1 },
    { id: 9202, pc_id: 201, block_id: 301, building_id: 401, floor_id: 502, name: 'Meeting Room 2', description: null, owner: 'fms',     seats: 12, status: 1 },
    { id: 9203, pc_id: 202, block_id: 303, building_id: 403, floor_id: 503, name: 'Store Room',     description: null, owner: 'embassy', seats: 0,  status: 1 },
  ];
}

// ---------------------------------------------------------------------------
// FM writes
// ---------------------------------------------------------------------------

async function assertMigration061(conn) {
  const [[r]] = await conn.execute(
    "SELECT COUNT(*) n FROM information_schema.COLUMNS " +
    " WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'facilities' " +
    "   AND COLUMN_NAME IN ('source_system','source_ref','source_name','booking_owner')"
  );
  if (Number(r.n) < 4) {
    throw new Error('FM `facilities` is missing the migration-061 columns (source_system, source_ref, source_name, booking_owner). Run `npm run migrate` in the FM backend first.');
  }
}

async function loadFmLookups(conn, tenantId) {
  const [sites] = await conn.execute(
    'SELECT id, source_ref FROM `sites` WHERE tenant_id = ? AND source_system = ? AND source_ref IS NOT NULL AND trash = 0',
    [tenantId, SRC]
  );
  const [floors] = await conn.execute(
    'SELECT id, site_id, source_ref FROM `floors` WHERE tenant_id = ? AND source_system = ? AND source_ref IS NOT NULL AND trash = 0',
    [tenantId, SRC]
  );
  const [facilities] = await conn.execute(
    'SELECT id, site_id, floor_id, name, source_name, booking_owner, status, trash, source_ref ' +
    '  FROM `facilities` WHERE tenant_id = ? AND source_system = ? AND source_ref IS NOT NULL',
    [tenantId, SRC]
  );
  return {
    pcToSite:      new Map(sites.map((s) => [Number(s.source_ref), s.id])),
    floorToFm:     new Map(floors.map((f) => [Number(f.source_ref), { id: f.id, site_id: f.site_id }])),
    locToFacility: new Map(facilities.map((f) => [Number(f.source_ref), f])),
  };
}

async function upsertFacility(conn, tenantId, loc, siteId, floorId, lk, stats, plan) {
  const ex = lk.locToFacility.get(loc.id);

  if (!ex) {
    // First time: everything from Embassy. Whether FM may book the room is
    // booking_owner's job, not status's.
    const status = fmStatus(loc.status);
    const [r] = await conn.execute(
      'INSERT INTO `facilities` (tenant_id, site_id, floor_id, name, type, capacity, offline_capacity, description, ' +
      '                          status, trash, public_listed, source_system, source_ref, source_name, booking_owner) ' +
      "VALUES (?, ?, ?, ?, 'other', ?, 0, ?, ?, 0, 0, ?, ?, ?, ?)",
      [tenantId, siteId, floorId, loc.name, loc.seats, loc.description, status, SRC, loc.id, loc.name, loc.owner]
    );
    lk.locToFacility.set(loc.id, { id: r.insertId, site_id: siteId, floor_id: floorId, name: loc.name, source_name: loc.name, booking_owner: loc.owner, status, trash: 0, source_ref: loc.id });
    stats.inserted++;
    plan.push({ action: 'INSERT', loc_id: loc.id, name: loc.name, owner: loc.owner, status, floor_id: floorId, site_id: siteId, note: '' });
    return;
  }

  // Later runs: only the sync-owned fields (see header).
  const adminRenamed = ex.source_name != null && ex.name !== ex.source_name;
  const name = adminRenamed ? ex.name : loc.name;
  const ownerFlip = ex.booking_owner !== loc.owner;
  const status = Number(ex.status); // admin-owned; an owner flip never touches it

  const changes = [];
  if (Number(ex.site_id) !== Number(siteId)) changes.push('site');
  if ((ex.floor_id == null ? null : Number(ex.floor_id)) !== (floorId == null ? null : Number(floorId))) changes.push('floor');
  if (ex.name !== name) changes.push('name "' + ex.name + '" -> "' + name + '"');
  if (ex.source_name !== loc.name) changes.push(adminRenamed ? 'Embassy renamed to "' + loc.name + '" (admin name "' + ex.name + '" kept)' : 'source_name');
  if (ownerFlip) changes.push('owner ' + ex.booking_owner + ' -> ' + loc.owner);
  if (Number(ex.trash) === 1) changes.push('revived (trash 1 -> 0)');

  if (!changes.length) {
    stats.unchanged++;
    plan.push({ action: 'unchanged', loc_id: loc.id, name: ex.name, owner: loc.owner, status, floor_id: floorId, site_id: siteId, note: '' });
    return;
  }
  await conn.execute(
    'UPDATE `facilities` SET site_id = ?, floor_id = ?, name = ?, source_name = ?, booking_owner = ?, status = ?, trash = 0 WHERE id = ?',
    [siteId, floorId, name, loc.name, loc.owner, status, ex.id]
  );
  stats.updated++;
  plan.push({ action: 'UPDATE', loc_id: loc.id, name, owner: loc.owner, status, floor_id: floorId, site_id: siteId, note: changes.join('; ') });
}

// Synced facilities whose Embassy location is gone (trashed, or became a
// pantry room) are soft-retired, never deleted.
async function retireMissing(conn, seen, lk, stats, plan) {
  for (const [locId, f] of lk.locToFacility) {
    if (seen.has(locId) || Number(f.trash) === 1) continue;
    await conn.execute('UPDATE `facilities` SET trash = 1 WHERE id = ?', [f.id]);
    stats.retired++;
    plan.push({ action: 'RETIRE', loc_id: locId, name: f.name, owner: f.booking_owner, status: Number(f.status), floor_id: f.floor_id, site_id: f.site_id, note: 'location no longer in Embassy (trash = 1, not deleted)' });
  }
}

/**
 * Pull Embassy locations for `orgId` and upsert into FM tenant `tenantId`'s
 * facilities. dryRun rolls the transaction back (writes nothing). Returns a
 * summary with a per-location plan.
 */
async function runImport({ orgId = 13, tenantId = 10, dryRun = false } = {}) {
  const mode = currentMode();
  const src = mode === 'mock' ? { flagPresent: true, locations: mockLocations() } : await fetchLocationsLive(orgId);
  const { flagPresent, locations } = src;

  const stats = { inserted: 0, updated: 0, unchanged: 0, retired: 0, skipped: 0 };
  const skipped = [];
  const plan = [];

  const conn = await fmDb.getConnection();
  try {
    await conn.beginTransaction();
    await assertMigration061(conn);
    const lk = await loadFmLookups(conn, tenantId);

    const seen = new Set();
    for (const loc of locations) {
      const fl = loc.floor_id ? lk.floorToFm.get(loc.floor_id) || null : null;
      const siteId = (fl && fl.site_id) || (loc.pc_id ? lk.pcToSite.get(loc.pc_id) : null) || null;
      if (!siteId) {
        stats.skipped++;
        skipped.push(`location ${loc.id} (${loc.name}) — pc_id ${loc.pc_id} is not an imported site`);
        continue;
      }
      if (!fl) skipped.push(`location ${loc.id} (${loc.name}) — floor_id ${loc.floor_id} not synced; imported with floor = NULL`);
      seen.add(loc.id);
      await upsertFacility(conn, tenantId, loc, siteId, fl ? fl.id : null, lk, stats, plan);
    }
    await retireMissing(conn, seen, lk, stats, plan);

    if (dryRun) await conn.rollback();
    else await conn.commit();
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }

  return {
    orgId, tenantId, dryRun, mode,
    flagColumn: FLAG_COLUMN,
    flagPresent,
    note: flagPresent ? '' : 'Embassy has no `' + FLAG_COLUMN + '` column yet: every room imported as booking_owner = embassy (not bookable in FM) until Embassy deploys its migration.',
    fetched: {
      locations: locations.length,
      fms: locations.filter((l) => l.owner === 'fms').length,
      embassy: locations.filter((l) => l.owner === 'embassy').length,
    },
    stats, plan, skipped,
  };
}

module.exports = { runImport };
