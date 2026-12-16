// Embassy pantry -> FM pantry importer (runs INSIDE the bridge, after the
// org-hierarchy sync so FM sites/floors already exist to attach pantries to).
//
// READS Embassy (read-only, via db.js):
//   0_org_pc_locations (is_pntry=1)            pantry ROOMS        -> FM `pantries` (+ floor_id)
//   60_pntry_roster + 60_pntry_roster_item
//     + 60_food_item_master                    current MENU        -> FM `pantry_menu_items`
//   60_pntry_loc_map (+ 0_org_pc_locations)    rooms a pantry SERVES -> FM `pantry_locations`
// WRITES FM via fmDb.js. Idempotent: every FM row is keyed to its Embassy PK via
// (source_system='embassy', source_ref) — FM migration 055 — so a re-run UPSERTS
// instead of duplicating.
//
// Orders are deliberately NOT synced here: in the target flow orders start in
// FM, go to Embassy, and their status comes back by webhook.
//
// Scope: the campuses (0_org_pc) under the Embassy org (org_id 13). Scoping by
// campus rather than by each row's own org_id matches how importHierarchy.js
// resolves parents (and keeps the Gigaplex-style mis-tagged rows consistent).
//
// Parent resolution (all via the source_ref values importHierarchy.js wrote,
// FM migration 060: Embassy pc = site, Embassy block = block):
//   pantry room.pc_id     -> FM site   (sites.source_ref = pc id)        REQUIRED
//                            (fallback: the site of blocks.source_ref = block id)
//   pantry room.floor_id  -> FM floor  (floors.source_ref = floor id)    optional
//   served room.pc_id / block_id / floor_id -> FM site / floor of that room
//                                      (pantry's own site is the fallback)

const db = require('./db');       // Embassy read
const fmDb = require('./fmDb');   // FM write

const SRC = 'embassy';

function currentMode() {
  return String(process.env.BRIDGE_MODE || 'mock').toLowerCase() === 'live' ? 'live' : 'mock';
}
const fmStatus = (s) => (Number(s) === 1 ? 1 : 0);

// 60_food_item_master.rate is a VARCHAR — be forgiving.
function toPrice(rate) {
  const n = parseFloat(String(rate == null ? '' : rate).replace(/[^0-9.]/g, ''));
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}
function pad2(n) { return (n < 10 ? '0' : '') + n; }
function ymd(d) { return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
function clip(s, n, fallback) {
  const t = String(s == null ? '' : s).trim();
  return (t || fallback || '').slice(0, n);
}

// ---------------------------------------------------------------------------
// Embassy reads (live)
// ---------------------------------------------------------------------------

async function fetchPantryRoomsLive(orgId) {
  const rows = await db.query(
    'SELECT l.id, l.pc_id, l.block_id, l.floor_id, l.location_desc, l.status ' +
    '  FROM `0_org_pc_locations` l ' +
    '  JOIN `0_org_pc` pc ON pc.pc_id = l.pc_id AND pc.org_id = ? AND pc.trash = 0 ' +
    ' WHERE l.is_pntry = 1 AND l.trash = 0 ' +
    ' ORDER BY l.id',
    [orgId]
  );
  return rows.map((r) => ({
    id: Number(r.id),
    pc_id: Number(r.pc_id),
    block_id: Number(r.block_id),
    floor_id: Number(r.floor_id),
    name: clip(r.location_desc, 128, 'Pantry ' + r.id),
    status: Number(r.status),
  }));
}

// Current menu per pantry room = the roster in effect today (date <= today and
// end_date empty or >= today); if none, the most recent roster. Returns
// Map(roomId -> [{ item_id, name, is_paid, price }]).
async function fetchMenusLive(roomIds) {
  const menus = new Map();
  if (!roomIds.length) return menus;

  const rosters = await db.query(
    'SELECT id, loc_id, `date`, end_date ' +
    '  FROM `60_pntry_roster` ' +
    ' WHERE loc_id IN (?) AND trash = 0 AND status = 1 ' +
    ' ORDER BY loc_id, `date` DESC, id DESC',
    [roomIds]
  );
  const today = ymd(new Date());
  const pick = new Map();   // roomId -> rosterId in effect today
  const latest = new Map(); // roomId -> most recent rosterId (fallback)
  for (const r of rosters) {
    const loc = Number(r.loc_id);
    if (!latest.has(loc)) latest.set(loc, Number(r.id));
    if (pick.has(loc)) continue;
    const start = String(r.date || '').slice(0, 10);
    const end = r.end_date ? String(r.end_date).slice(0, 10) : null;
    const openEnded = !end || end.startsWith('0000-00-00');
    if (start <= today && (openEnded || end >= today)) pick.set(loc, Number(r.id));
  }
  for (const [loc, id] of latest) if (!pick.has(loc)) pick.set(loc, id);

  const rosterIds = [...pick.values()];
  if (!rosterIds.length) return menus;
  const rosterToRoom = new Map([...pick].map(([loc, id]) => [id, loc]));

  const items = await db.query(
    'SELECT ri.roster_id, ri.item_id, fim.item_name, fim.is_paid, fim.rate ' +
    '  FROM `60_pntry_roster_item` ri ' +
    '  JOIN `60_food_item_master` fim ON fim.item_id = ri.item_id ' +
    ' WHERE ri.roster_id IN (?) AND ri.trash = 0 AND ri.status = 1 ' +
    ' ORDER BY ri.roster_id, ri.id',
    [rosterIds]
  );
  for (const it of items) {
    const room = rosterToRoom.get(Number(it.roster_id));
    if (room == null) continue;
    if (!menus.has(room)) menus.set(room, []);
    const list = menus.get(room);
    const itemId = Number(it.item_id);
    if (list.some((x) => x.item_id === itemId)) continue; // same item twice on one roster
    list.push({
      item_id: itemId,
      name: clip(it.item_name, 128, 'Item ' + itemId),
      is_paid: Number(it.is_paid) === 1 ? 1 : 0,
      price: toPrice(it.rate),
    });
  }
  return menus;
}

// Rooms each pantry serves. Embassy keys the map by the pantry ROOM id
// (60_pntry_loc_map.pantry_id = 0_org_pc_locations.id of the pantry) and the
// served room id (loc_id; 0 = every room). Returns
// Map(pantryRoomId -> [{ loc_id, name, block_id, floor_id, is_wildcard }]).
async function fetchServedLocationsLive(roomIds) {
  const out = new Map();
  if (!roomIds.length) return out;
  const rows = await db.query(
    'SELECT m.pantry_id AS pantry_room_id, m.loc_id, ' +
    '       l.id AS l_id, l.location_desc, l.pc_id, l.block_id, l.floor_id, l.trash AS l_trash ' +
    '  FROM `60_pntry_loc_map` m ' +
    '  LEFT JOIN `0_org_pc_locations` l ON l.id = m.loc_id ' +
    ' WHERE m.pantry_id IN (?) AND m.trash = 0 AND m.status = 1 ' +
    ' ORDER BY m.pantry_id, m.loc_id',
    [roomIds]
  );
  for (const r of rows) {
    const pr = Number(r.pantry_room_id);
    const locId = Number(r.loc_id) || 0;
    if (!out.has(pr)) out.set(pr, []);
    const list = out.get(pr);
    if (list.some((x) => x.loc_id === locId)) continue;
    if (locId === 0) {
      list.push({ loc_id: 0, name: 'All locations', block_id: null, floor_id: null, is_wildcard: 1 });
      continue;
    }
    if (r.l_id == null || Number(r.l_trash) === 1) continue; // dangling / deleted room
    list.push({
      loc_id: locId,
      name: clip(r.location_desc, 160, 'Location ' + locId),
      pc_id: Number(r.pc_id) || null,
      block_id: Number(r.block_id) || null,
      floor_id: Number(r.floor_id) || null,
      is_wildcard: 0,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Mock (BRIDGE_MODE=mock) — ids line up with orgHierarchy.mockHierarchy so the
// FM wiring can be exercised end-to-end without the Embassy subnet.
// ---------------------------------------------------------------------------

function mockPantryData() {
  const rooms = [
    { id: 9101, pc_id: 201, block_id: 301, floor_id: 501, name: 'Tower 1 Pantry',   status: 1 },
    { id: 9102, pc_id: 202, block_id: 303, floor_id: 503, name: 'GolfLinks Pantry', status: 1 },
  ];
  const menus = new Map([
    [9101, [
      { item_id: 7001, name: 'Masala Chai',  is_paid: 0, price: 0 },
      { item_id: 7002, name: 'Veg Sandwich', is_paid: 1, price: 60 },
    ]],
    [9102, [
      { item_id: 7001, name: 'Masala Chai',  is_paid: 0, price: 0 },
    ]],
  ]);
  const locations = new Map([
    [9101, [
      { loc_id: 9201, name: 'Meeting Room 1', pc_id: 201, block_id: 301, floor_id: 501, is_wildcard: 0 },
      { loc_id: 9202, name: 'Meeting Room 2', pc_id: 201, block_id: 301, floor_id: 502, is_wildcard: 0 },
    ]],
    [9102, [
      { loc_id: 0, name: 'All locations', block_id: null, floor_id: null, is_wildcard: 1 },
    ]],
  ]);
  return { rooms, menus, locations };
}

// ---------------------------------------------------------------------------
// FM writes
// ---------------------------------------------------------------------------

// Lookups from rows the hierarchy sync (and earlier pantry syncs) already wrote.
async function loadFmLookups(conn, tenantId) {
  const [sites] = await conn.execute(
    'SELECT id, source_ref FROM `sites` WHERE tenant_id = ? AND source_system = ? AND source_ref IS NOT NULL AND trash = 0',
    [tenantId, SRC]
  );
  const [blocks] = await conn.execute(
    'SELECT id, site_id, source_ref FROM `blocks` WHERE tenant_id = ? AND source_system = ? AND source_ref IS NOT NULL AND trash = 0',
    [tenantId, SRC]
  );
  const [floors] = await conn.execute(
    'SELECT id, site_id, source_ref FROM `floors` WHERE tenant_id = ? AND source_system = ? AND source_ref IS NOT NULL AND trash = 0',
    [tenantId, SRC]
  );
  const [pantries] = await conn.execute(
    'SELECT id, site_id, floor_id, source_ref FROM `pantries` WHERE tenant_id = ? AND source_system = ? AND source_ref IS NOT NULL',
    [tenantId, SRC]
  );
  return {
    pcToSite:     new Map(sites.map((s) => [Number(s.source_ref), s.id])),
    blockToSite:  new Map(blocks.map((b) => [Number(b.source_ref), b.site_id])),
    floorToFm:    new Map(floors.map((f) => [Number(f.source_ref), { id: f.id, site_id: f.site_id }])),
    roomToPantry: new Map(pantries.map((p) => [Number(p.source_ref), { id: p.id, site_id: p.site_id, floor_id: p.floor_id }])),
  };
}

async function upsertPantry(conn, tenantId, room, siteId, floorId, lk, stats) {
  const existing = lk.roomToPantry.get(room.id);
  if (existing) {
    // trash is deliberately left alone: if an FM admin soft-deleted a synced
    // pantry we don't resurrect it, but we keep its data current.
    await conn.execute(
      'UPDATE `pantries` SET site_id = ?, floor_id = ?, name = ?, status = ? WHERE id = ?',
      [siteId, floorId, room.name, fmStatus(room.status), existing.id]
    );
    existing.site_id = siteId; existing.floor_id = floorId;
    stats.pantries.updated++;
    return existing.id;
  }
  const [r] = await conn.execute(
    'INSERT INTO `pantries` (tenant_id, site_id, floor_id, name, status, source_system, source_ref) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [tenantId, siteId, floorId, room.name, fmStatus(room.status), SRC, room.id]
  );
  lk.roomToPantry.set(room.id, { id: r.insertId, site_id: siteId, floor_id: floorId });
  stats.pantries.inserted++;
  return r.insertId;
}

// Make the pantry's synced menu equal to `items`. Items that dropped off the
// roster are set status=0 (not deleted) so anything referencing them survives.
async function syncMenu(conn, pantryId, items, stats) {
  const [rows] = await conn.execute(
    'SELECT id, source_ref, status FROM `pantry_menu_items` WHERE pantry_id = ? AND source_system = ?',
    [pantryId, SRC]
  );
  const bySrc = new Map(rows.map((r) => [Number(r.source_ref), r]));
  const keep = new Set();

  for (const it of items) {
    const ex = bySrc.get(it.item_id);
    if (ex) {
      await conn.execute(
        'UPDATE `pantry_menu_items` SET name = ?, price = ?, is_paid = ?, status = 1 WHERE id = ?',
        [it.name, it.price, it.is_paid, ex.id]
      );
      stats.menuItems.updated++;
    } else {
      await conn.execute(
        'INSERT INTO `pantry_menu_items` (pantry_id, name, meal_time_id, price, is_paid, status, source_system, source_ref) ' +
        'VALUES (?, ?, NULL, ?, ?, 1, ?, ?)',
        [pantryId, it.name, it.price, it.is_paid, SRC, it.item_id]
      );
      stats.menuItems.inserted++;
    }
    keep.add(it.item_id);
  }
  for (const [src, r] of bySrc) {
    if (keep.has(src) || Number(r.status) !== 1) continue;
    await conn.execute('UPDATE `pantry_menu_items` SET status = 0 WHERE id = ?', [r.id]);
    stats.menuItems.deactivated++;
  }
}

// Make the pantry's served-room list equal to `locs`. Rooms that dropped off
// the map are set status=0 (not deleted).
async function syncLocations(conn, tenantId, pantryId, pantrySiteId, locs, lk, stats) {
  const [rows] = await conn.execute(
    'SELECT id, source_ref, status FROM `pantry_locations` WHERE pantry_id = ? AND source_system = ?',
    [pantryId, SRC]
  );
  const bySrc = new Map(rows.map((r) => [Number(r.source_ref), r]));
  const keep = new Set();

  for (const loc of locs) {
    const fl = loc.floor_id ? lk.floorToFm.get(loc.floor_id) : null;
    const siteId = (loc.pc_id && lk.pcToSite.get(loc.pc_id)) || (loc.block_id && lk.blockToSite.get(loc.block_id)) || (fl ? fl.site_id : null) || pantrySiteId;
    const floorId = fl ? fl.id : null;
    const ex = bySrc.get(loc.loc_id);
    if (ex) {
      await conn.execute(
        'UPDATE `pantry_locations` SET site_id = ?, floor_id = ?, name = ?, is_wildcard = ?, status = 1 WHERE id = ?',
        [siteId, floorId, loc.name, loc.is_wildcard ? 1 : 0, ex.id]
      );
      stats.locations.updated++;
    } else {
      await conn.execute(
        'INSERT INTO `pantry_locations` (tenant_id, pantry_id, site_id, floor_id, name, is_wildcard, status, source_system, source_ref) ' +
        'VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)',
        [tenantId, pantryId, siteId, floorId, loc.name, loc.is_wildcard ? 1 : 0, SRC, loc.loc_id]
      );
      stats.locations.inserted++;
    }
    keep.add(loc.loc_id);
  }
  for (const [src, r] of bySrc) {
    if (keep.has(src) || Number(r.status) !== 1) continue;
    await conn.execute('UPDATE `pantry_locations` SET status = 0 WHERE id = ?', [r.id]);
    stats.locations.deactivated++;
  }
}

/**
 * Pull Embassy pantry rooms + current menus + served rooms for `orgId` and
 * upsert into FM tenant `tenantId`. dryRun rolls the transaction back (writes
 * nothing). Returns a summary.
 */
async function runImport({ orgId = 13, tenantId = 10, dryRun = false } = {}) {
  const mode = currentMode();
  const mock = mode === 'mock' ? mockPantryData() : null;

  const pantry = mock ? mock.rooms : await fetchPantryRoomsLive(orgId);
  const pantryIds = pantry.map((r) => r.id);
  const menus = mock ? mock.menus : await fetchMenusLive(pantryIds);
  const locations = mock ? mock.locations : await fetchServedLocationsLive(roomIds);

  const stats = {
    pantries:  { inserted: 0, updated: 0, skipped: 0 },
    menuItems: { inserted: 0, updated: 0, deactivated: 0 },
    locations: { inserted: 0, updated: 0, deactivated: 0 },
  };
  const skipped = [];

  const conn = await fmDb.getConnection();
  try {
    await conn.beginTransaction();
    const lk = await loadFmLookups(conn, tenantId);

    for (const room of rooms) {
      const siteId = lk.pcToSite.get(room.pc_id) || lk.blockToSite.get(room.block_id) || null;
      if (!siteId) {
        stats.pantries.skipped++;
        skipped.push(`pantry room ${room.id} (${room.name}) — pc_id ${room.pc_id} / block_id ${room.block_id} is not an imported site`);
        continue;
      }
      const fl = lk.floorToFm.get(room.floor_id) || null;
      const pantryId = await upsertPantry(conn, tenantId, room, siteId, fl ? fl.id : null, lk, stats);
      await syncMenu(conn, pantryId, menus.get(room.id) || [], stats);
      await syncLocations(conn, tenantId, pantryId, siteId, locations.get(room.id) || [], lk, stats);
    }

    if (dryRun) await conn.rollback();
    else await conn.commit();
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }

  let menuCount = 0;
  for (const list of menus.values()) menuCount += list.length;
  let locCount = 0;
  for (const list of locations.values()) locCount += list.length;
  return {
    orgId, tenantId, dryRun, mode,
    fetched: { pantries: rooms.length, menuItems: menuCount, locations: locCount },
    stats, skipped,
  };
}

module.exports = { runImport };
