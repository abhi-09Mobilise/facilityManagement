// Embassy pantry -> FM daily sync (Option B).
//
// Reads Embassy's pantry aggregates PER DAY (queries.aggregateDaily) and writes
// them into FM's `embassy_pantry_daily` + `embassy_pantry_item_daily` tables
// (migration 055). The FM dashboard then reads its own DB instead of calling
// Embassy live.
//
// Idempotent: each run DELETEs the synced window for (tenant_id, pc_id) and
// re-INSERTs it, so re-running (or overlapping windows) never duplicates and
// always reflects the latest Embassy state (orders delivered since last run,
// in-progress counts, etc.).

const db = require('./db');       // Embassy read
const fmDb = require('./fmDb');   // FM write
const queries = require('./queries');

function currentMode() {
  return String(process.env.BRIDGE_MODE || 'mock').toLowerCase() === 'live' ? 'live' : 'mock';
}
function pad2(n) { return (n < 10 ? '0' : '') + n; }
function isoOf(d) { return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
function todayIso() { return isoOf(new Date()); }
function isoDaysAgo(iso, days) {
  const d = new Date(iso + 'T00:00:00');
  d.setDate(d.getDate() - days);
  return isoOf(d);
}

// Small deterministic mock so BRIDGE_MODE=mock can exercise the write path.
function mockDaily(from, to) {
  const days = [];
  const items = [];
  let cur = new Date(from + 'T00:00:00');
  const end = new Date(to + 'T00:00:00');
  let i = 0;
  while (cur <= end) {
    const day = isoOf(cur);
    const created = 8 + (i % 5) * 3;
    const delivered = Math.max(0, created - 2 - (i % 3));
    days.push({
      day, created, delivered,
      in_progress: created - delivered,
      delivery_sum_sec: delivered * (18 * 60 + (i % 7) * 60), // ~18-24 min each
      delivered_timed: delivered,
    });
    items.push({ day, name: 'Masala Chai', orders: 4 + (i % 4) });
    items.push({ day, name: 'Veg Sandwich', orders: 2 + (i % 3) });
    cur.setDate(cur.getDate() + 1); i += 1;
  }
  return { days, items };
}

/**
 * Pull Embassy pantry aggregates for the last `days` days and write them into
 * FM for (pcId -> tenantId). dryRun rolls back (writes nothing).
 */
async function runPantrySync({ pcId, tenantId, days = 90, dryRun = false } = {}) {
  if (!pcId || !tenantId) throw new Error('runPantrySync: pcId and tenantId are required');
  const to = todayIso();
  const from = isoDaysAgo(to, days);
  const fromDt = from + ' 00:00:00';
  const toDt = isoDaysAgo(to, -1) + ' 00:00:00'; // to + 1 day (half-open window)

  const agg = currentMode() === 'mock'
    ? mockDaily(from, to)
    : await queries.aggregateDaily(pcId, fromDt, toDt);

  const conn = await fmDb.getConnection();
  try {
    await conn.beginTransaction();
    // Replace the whole window so re-syncs are clean (and drop days that went to 0).
    await conn.execute(
      'DELETE FROM `embassy_pantry_daily` WHERE tenant_id = ? AND pc_id = ? AND `day` >= ? AND `day` <= ?',
      [tenantId, pcId, from, to]
    );
    await conn.execute(
      'DELETE FROM `embassy_pantry_item_daily` WHERE tenant_id = ? AND pc_id = ? AND `day` >= ? AND `day` <= ?',
      [tenantId, pcId, from, to]
    );
    for (const d of agg.days) {
      await conn.execute(
        'INSERT INTO `embassy_pantry_daily` ' +
        '  (tenant_id, pc_id, `day`, created, delivered, in_progress, delivery_sum_sec, delivered_timed) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [tenantId, pcId, d.day, d.created, d.delivered, d.in_progress, d.delivery_sum_sec, d.delivered_timed]
      );
    }
    for (const it of agg.items) {
      if (!it.name) continue;
      await conn.execute(
        'INSERT INTO `embassy_pantry_item_daily` (tenant_id, pc_id, `day`, item_name, orders) VALUES (?, ?, ?, ?, ?)',
        [tenantId, pcId, it.day, String(it.name).slice(0, 190), it.orders]
      );
    }
    if (dryRun) await conn.rollback(); else await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }

  return { pcId, tenantId, from, to, dryRun, mode: currentMode(), dayRows: agg.days.length, itemRows: agg.items.length };
}

module.exports = { runPantrySync };
