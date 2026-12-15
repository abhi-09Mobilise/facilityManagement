// One-time conversion of a tenant from the pre-060 Embassy layout to the
// 060 hierarchy. Run ONCE per tenant, BEFORE the first hierarchy sync with the
// new mapping (importHierarchy refuses to run while the old layout is present).
//
//   before (pre-060)                      after (060)
//   organisations <- 0_org_pl             organisations <- 0_org        (one row)
//   sites         <- 0_org_pc_block       customers     <- 0_org_pl
//                                         sites         <- 0_org_pc
//                                         blocks        <- 0_org_pc_block
//
// What it does, inside ONE transaction (rolled back unless --apply):
//   1. creates the organisation row for the Embassy org (name: decrypted
//      org_name if a key is set, else the FM tenant name)
//   2. creates customers from the legacy organisation rows (pl)
//   3. retags legacy site rows (source_system 'embassy' -> 'embassy_block') so
//      the (tenant, source_system, source_ref) key is free for the real sites
//   4. creates the real sites (pc) under their customer
//   5. creates blocks from the legacy site rows, under the right pc site
//   6. re-points everything that hung off a legacy site to the new site + block:
//      buildings, floors, facilities, pantries, pantry_locations, pantry_orders,
//      users, departments, occupancy_daily
//   7. re-points everything that hung off a legacy organisation to the new
//      organisation (+ customer): users, departments, buildings, hand-made sites
//   8. soft-retires the legacy rows (trash = 1, status = 0). Nothing is deleted.
//
// Usage (from the bridge folder, BRIDGE_MODE=live):
//     node src/scripts/migrate_hierarchy_060.js          # dry run: prints the plan, writes nothing
//     node src/scripts/migrate_hierarchy_060.js --apply  # commit
// Scope: EMBASSY_ORG_ID (13) -> FM_TENANT_ID (10) from .env.

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });

const db = require('../db');
const fmDb = require('../fmDb');
const orgHierarchy = require('../orgHierarchy');

const SRC = 'embassy';
const apply = process.argv.includes('--apply');

async function count(conn, sql, params) {
  const [r] = await conn.execute(sql, params);
  return r.affectedRows;
}

async function main() {
  if (String(process.env.BRIDGE_MODE || 'mock').toLowerCase() !== 'live') {
    throw new Error('BRIDGE_MODE must be live (this script converts real FM data from the real Embassy hierarchy)');
  }
  const orgId = Number(process.env.EMBASSY_ORG_ID || 13);
  const tenantId = Number(process.env.FM_TENANT_ID || 10);
  console.log(`Embassy org ${orgId} -> FM tenant ${tenantId}   ${apply ? '(APPLY)' : '(DRY RUN — rolled back)'}\n`);

  const tree = await orgHierarchy.fetchHierarchyLive(orgId);
  const plIds = tree.customers.map((c) => c.pl_id);
  const blockIds = tree.blocks.map((b) => b.id);
  const pcOfBlock = new Map(tree.blocks.map((b) => [b.id, b.pc_id]));
  const pcById = new Map(tree.sites.map((s) => [s.pc_id, s]));
  const plById = new Map(tree.customers.map((c) => [c.pl_id, c]));
  if (plIds.includes(orgId)) {
    throw new Error('A pl_id equals the org_id (' + orgId + '); legacy organisation rows cannot be told apart. Stop and review manually.');
  }

  const conn = await fmDb.getConnection();
  const report = { created: {}, repointed: {}, retired: {}, notes: [] };
  const inc = (bucket, key, n = 1) => { report[bucket][key] = (report[bucket][key] || 0) + n; };
  try {
    await conn.beginTransaction();

    // ---- what is there today
    const [legacyOrgs] = await conn.execute(
      'SELECT id, name, source_ref FROM `organisations` WHERE tenant_id = ? AND source_system = ? AND trash = 0 AND source_ref IN (' + (plIds.length ? plIds.map(() => '?').join(',') : 'NULL') + ')',
      [tenantId, SRC, ...plIds]);
    const [legacySites] = await conn.execute(
      'SELECT id, name, source_ref, organisation_id FROM `sites` WHERE tenant_id = ? AND source_system = ? AND trash = 0 AND source_ref IN (' + (blockIds.length ? blockIds.map(() => '?').join(',') : 'NULL') + ')',
      [tenantId, SRC, ...blockIds]);
    const [[existingOrg]] = await conn.execute(
      'SELECT id, name FROM `organisations` WHERE tenant_id = ? AND source_system = ? AND source_ref = ? LIMIT 1', [tenantId, SRC, orgId]);
    const [[existingBlocks]] = await conn.execute(
      'SELECT COUNT(*) n FROM `blocks` WHERE tenant_id = ? AND source_system = ?', [tenantId, SRC]);

    console.log('Found: legacy organisations (pl) =', legacyOrgs.length, '| legacy sites (block) =', legacySites.length,
      '| org row exists =', !!existingOrg, '| embassy blocks =', Number(existingBlocks.n));
    if (legacyOrgs.length === 0 && legacySites.length === 0) {
      console.log('\nNothing to migrate — this tenant is already on the 060 layout.');
      await conn.rollback(); return;
    }

    // ---- 1. organisation row for the Embassy org
    let orgFmId = existingOrg ? existingOrg.id : null;
    if (!orgFmId) {
      let name = tree.org.org_name;
      if (!name) { const [t] = await conn.execute('SELECT name FROM `tenants` WHERE id = ? LIMIT 1', [tenantId]); name = (t[0] && t[0].name) || ('Organisation ' + orgId); }
      let slug = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 72) || 'org';
      const [clash] = await conn.execute('SELECT id FROM `organisations` WHERE tenant_id = ? AND slug = ? LIMIT 1', [tenantId, slug]);
      if (clash.length) slug = (slug + '-' + orgId).slice(0, 80);
      const [r] = await conn.execute(
        'INSERT INTO `organisations` (tenant_id, name, slug, status, source_system, source_ref) VALUES (?, ?, ?, 1, ?, ?)',
        [tenantId, name, slug, SRC, orgId]);
      orgFmId = r.insertId; inc('created', 'organisations');
      console.log(`+ organisation "${name}" (id ${orgFmId}, ref org ${orgId})`);
    }

    // ---- 2. customers from pl (one per Embassy customer, whether or not a legacy org row exists)
    const plToCustomer = new Map();
    for (const pl of tree.customers) {
      const [ex] = await conn.execute('SELECT id FROM `customers` WHERE tenant_id = ? AND source_system = ? AND source_ref = ? LIMIT 1', [tenantId, SRC, pl.pl_id]);
      if (ex.length) { plToCustomer.set(pl.pl_id, ex[0].id); continue; }
      const [r] = await conn.execute(
        'INSERT INTO `customers` (tenant_id, organisation_id, name, code, logo_url, status, source_system, source_ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [tenantId, orgFmId, pl.pl_name, pl.pl_ext_id || null, pl.logo || null, Number(pl.status) === 1 ? 1 : 0, SRC, pl.pl_id]);
      plToCustomer.set(pl.pl_id, r.insertId); inc('created', 'customers');
      console.log(`+ customer "${pl.pl_name}" (id ${r.insertId}, ref pl ${pl.pl_id})`);
    }

    // ---- 3. retag legacy sites so their source_ref no longer collides with pc ids
    if (legacySites.length) {
      await conn.execute('UPDATE `sites` SET source_system = ? WHERE id IN (' + legacySites.map(() => '?').join(',') + ')',
        ['embassy_block', ...legacySites.map((s) => s.id)]);
    }

    // ---- 4. real sites from pc
    const pcToSite = new Map();
    for (const pc of tree.sites) {
      const [ex] = await conn.execute('SELECT id FROM `sites` WHERE tenant_id = ? AND source_system = ? AND source_ref = ? LIMIT 1', [tenantId, SRC, pc.pc_id]);
      if (ex.length) { pcToSite.set(pc.pc_id, ex[0].id); continue; }
      const customerId = plToCustomer.get(pc.pl_id) || null;
      const [r] = await conn.execute(
        'INSERT INTO `sites` (tenant_id, organisation_id, customer_id, name, code, status, source_system, source_ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [tenantId, orgFmId, customerId, pc.name, pc.pc_ext_id || null, Number(pc.status) === 1 ? 1 : 0, SRC, pc.pc_id]);
      pcToSite.set(pc.pc_id, r.insertId); inc('created', 'sites');
      console.log(`+ site "${pc.name}" (id ${r.insertId}, ref pc ${pc.pc_id}, customer ${customerId ? plById.get(pc.pl_id).pl_name : '—'})`);
    }

    // ---- 5 + 6. blocks from legacy sites, then re-point dependants
    // Only this tenant's rows move. A row of another tenant pointing at one of
    // these sites is a pre-existing inconsistency: reported, not touched.
    const DEPENDANTS = [
      ['buildings',        'UPDATE `buildings`        SET site_id = ?, block_id = ?, organisation_id = ? WHERE site_id = ? AND tenant_id = ?', (S, B) => [S, B, orgFmId, null, tenantId]],
      ['floors',           'UPDATE `floors`           SET site_id = ?, block_id = ? WHERE site_id = ? AND tenant_id = ?',                      (S, B) => [S, B, null, tenantId]],
      ['facilities',       'UPDATE `facilities`       SET site_id = ? WHERE site_id = ? AND tenant_id = ?',                                    (S) => [S, null, tenantId]],
      ['pantries',         'UPDATE `pantries`         SET site_id = ? WHERE site_id = ? AND tenant_id = ?',                                    (S) => [S, null, tenantId]],
      ['pantry_locations', 'UPDATE `pantry_locations` SET site_id = ? WHERE site_id = ? AND tenant_id = ?',                                    (S) => [S, null, tenantId]],
      ['pantry_orders',    'UPDATE `pantry_orders`    SET site_id = ? WHERE site_id = ? AND tenant_id = ?',                                    (S) => [S, null, tenantId]],
      ['users',            'UPDATE `users`            SET site_id = ? WHERE site_id = ? AND tenant_id = ?',                                    (S) => [S, null, tenantId]],
      ['departments',      'UPDATE `departments`      SET site_id = ? WHERE site_id = ? AND tenant_id = ?',                                    (S) => [S, null, tenantId]],
      ['occupancy_daily',  'UPDATE `occupancy_daily`  SET site_id = ? WHERE site_id = ? AND tenant_id = ?',                                    (S) => [S, null, tenantId]],
    ];
    const FOREIGN_CHECK = ['buildings', 'floors', 'facilities', 'pantries', 'users', 'departments'];
    for (const ls of legacySites) {
      const blockRef = Number(ls.source_ref);
      const pcId = pcOfBlock.get(blockRef);
      const siteId = pcId ? pcToSite.get(pcId) : null;
      if (!siteId) {
        report.notes.push(`legacy site "${ls.name}" (id ${ls.id}, block ${blockRef}) — block not found under org ${orgId} (trashed?); left untouched (source_system now embassy_block)`);
        continue;
      }
      const blk = tree.blocks.find((b) => b.id === blockRef);
      const [ex] = await conn.execute('SELECT id FROM `blocks` WHERE tenant_id = ? AND source_system = ? AND source_ref = ? LIMIT 1', [tenantId, SRC, blockRef]);
      let blockId;
      if (ex.length) blockId = ex[0].id;
      else {
        const [r] = await conn.execute(
          'INSERT INTO `blocks` (tenant_id, site_id, name, status, source_system, source_ref) VALUES (?, ?, ?, ?, ?, ?)',
          [tenantId, siteId, blk ? blk.block_name : ls.name, blk && Number(blk.status) === 1 ? 1 : 0, SRC, blockRef]);
        blockId = r.insertId; inc('created', 'blocks');
      }
      console.log(`+ block "${blk ? blk.block_name : ls.name}" (id ${blockId}) under site ${siteId}  <- legacy site ${ls.id}`);
      for (const [table, sql, args] of DEPENDANTS) {
        const params = args(siteId, blockId); params[params.length - 2] = ls.id;
        const n = await count(conn, sql, params);
        if (n) { inc('repointed', table, n); console.log(`    ~ ${table}: ${n} row(s) -> site ${siteId}`); }
      }
      for (const table of FOREIGN_CHECK) {
        const [[f]] = await conn.execute('SELECT COUNT(*) n FROM `' + table + '` WHERE site_id = ? AND tenant_id <> ?', [ls.id, tenantId]);
        if (Number(f.n)) report.notes.push(`${table}: ${f.n} row(s) of ANOTHER tenant point at legacy site ${ls.id} ("${ls.name}") — left untouched, review manually`);
      }
      await conn.execute('UPDATE `sites` SET trash = 1, status = 0 WHERE id = ?', [ls.id]);
      inc('retired', 'sites');
    }

    // ---- 7. legacy organisations (pl) -> org row + customer, then retire
    for (const lo of legacyOrgs) {
      const plId = Number(lo.source_ref);
      const customerId = plToCustomer.get(plId) || null;
      const moves = [
        ['users',       'UPDATE `users`       SET organisation_id = ?, customer_id = COALESCE(customer_id, ?) WHERE organisation_id = ?', [orgFmId, customerId, lo.id]],
        ['departments', 'UPDATE `departments` SET organisation_id = ? WHERE organisation_id = ?', [orgFmId, lo.id]],
        ['buildings',   'UPDATE `buildings`   SET organisation_id = ? WHERE organisation_id = ?', [orgFmId, lo.id]],
        ['sites',       'UPDATE `sites`       SET organisation_id = ?, customer_id = COALESCE(customer_id, ?) WHERE organisation_id = ? AND trash = 0', [orgFmId, customerId, lo.id]],
        ['customers',   'UPDATE `customers`   SET organisation_id = ? WHERE organisation_id = ?', [orgFmId, lo.id]],
      ];
      for (const [table, sql, params] of moves) {
        const n = await count(conn, sql, params);
        if (n) { inc('repointed', table + ' (org)', n); console.log(`    ~ ${table}: ${n} row(s) org ${lo.id} -> ${orgFmId}${customerId && (table === 'users' || table === 'sites') ? ' (customer ' + customerId + ')' : ''}`); }
      }
      await conn.execute("UPDATE `organisations` SET source_system = 'embassy_pl', trash = 1, status = 0 WHERE id = ?", [lo.id]);
      inc('retired', 'organisations');
      console.log(`- organisation "${lo.name}" (id ${lo.id}, pl ${plId}) retired -> customer ${customerId}`);
    }

    console.log('\nSummary:', JSON.stringify(report, null, 2));
    if (apply) { await conn.commit(); console.log('\nAPPLIED. Now run the hierarchy sync (node src/scripts/pull_hierarchy.js), then users, then pantry.'); }
    else { await conn.rollback(); console.log('\nDRY RUN — nothing written. Re-run with --apply to commit.'); }
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
}

main()
  .catch((e) => { console.error('[migrate_hierarchy_060] FAILED:', e && e.message); process.exitCode = 1; })
  .finally(async () => { try { await db.close(); } catch { /* noop */ } try { await fmDb.end(); } catch { /* noop */ } });
