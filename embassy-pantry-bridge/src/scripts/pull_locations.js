// Apply the Embassy -> FM locations sync (WRITES to the FM DB): Embassy
// locations (0_org_pc_locations, non-pantry) become FM facilities keyed on
// source_ref (FM migration 061). Idempotent, so re-running is safe.
//
// Run from the bridge folder (needs its .env: BRIDGE_MODE=live, EMBASSY_DB_*,
// FM_DB_*):
//     node src/scripts/pull_locations.js          # apply (writes)
//     node src/scripts/pull_locations.js --dry    # roll back (writes nothing), prints the plan
//
// Scope defaults to Embassy org_id 13 -> FM tenant 10 (override via
// EMBASSY_ORG_ID / FM_TENANT_ID in .env). A room is FM-bookable only when
// Embassy's 0_org_pc_locations.is_fms_booking = 1; while that column does not
// exist in Embassy yet, every room is imported as embassy-owned.

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });

const importLocations = require('../importLocations');
const db = require('../db');
const fmDb = require('../fmDb');

const dryRun = process.argv.includes('--dry');

async function main() {
  const orgId = Number(process.env.EMBASSY_ORG_ID || 13);
  const tenantId = Number(process.env.FM_TENANT_ID || 10);

  const r = await importLocations.runImport({ orgId, tenantId, dryRun });

  console.log(`\nMode: ${r.mode}   Embassy org ${orgId} -> FM tenant ${tenantId}   ${dryRun ? '(DRY RUN — rolled back)' : '(APPLIED)'}`);
  console.log(`Flag column: ${r.flagColumn}${r.flagPresent ? '' : ' (MISSING in Embassy)'}   Fetched: locations=${r.fetched.locations} (fms=${r.fetched.fms}, embassy=${r.fetched.embassy})`);
  if (r.note) console.log(`NOTE: ${r.note}`);
  console.log(`Facilities:  INSERT ${r.stats.inserted} · UPDATE ${r.stats.updated} · UNCHANGED ${r.stats.unchanged} · RETIRE ${r.stats.retired} · SKIP ${r.stats.skipped}`);
  if (r.plan.length) {
    console.log('\nPlan:');
    console.table(r.plan.map((p) => ({
      action: p.action, loc_id: p.loc_id, name: p.name, owner: p.owner, status: p.status,
      floor: p.floor_id == null ? '-' : p.floor_id, site: p.site_id, note: p.note,
    })));
  }
  if (r.skipped.length) {
    console.log('\nSkipped / notes:');
    r.skipped.forEach((s) => console.log(`  ${s}`));
  }
  console.log('');
}

main()
  .catch((e) => { console.error('[pull_locations] FAILED:', e && e.message); process.exitCode = 1; })
  .finally(async () => { try { await db.close(); } catch { /* noop */ } try { await fmDb.end(); } catch { /* noop */ } });
