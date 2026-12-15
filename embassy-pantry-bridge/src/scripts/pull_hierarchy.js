// Apply the Embassy -> FM hierarchy sync (WRITES to the FM DB): organisation,
// customers, sites, blocks, buildings, floors (FM migration 060 mapping).
// Idempotent (UPSERT on source_ref), so re-running is safe.
//
// Run from the bridge folder (needs its .env: BRIDGE_MODE=live, EMBASSY_DB_*,
// FM_DB_*):
//     node src/scripts/pull_hierarchy.js          # apply (writes)
//     node src/scripts/pull_hierarchy.js --dry    # roll back (writes nothing)
//
// A tenant still on the pre-060 layout must be converted first with
// migrate_hierarchy_060.js (this sync refuses to run otherwise).

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });

const importHierarchy = require('../importHierarchy');
const db = require('../db');
const fmDb = require('../fmDb');

const dryRun = process.argv.includes('--dry');

async function main() {
  const orgId = Number(process.env.EMBASSY_ORG_ID || 13);
  const tenantId = Number(process.env.FM_TENANT_ID || 10);

  const r = await importHierarchy.runImport({ orgId, tenantId, dryRun });

  console.log(`\nMode: ${r.mode}   Embassy org ${orgId} -> FM tenant ${tenantId}   ${dryRun ? '(DRY RUN — rolled back)' : '(APPLIED)'}`);
  console.log(`Fetched: customers=${r.fetched.customers} sites=${r.fetched.sites} blocks=${r.fetched.blocks} buildings=${r.fetched.buildings} floors=${r.fetched.floors}`);
  console.log(`Org name: ${r.names.org}   sites with encrypted names (fallback used): ${r.names.encryptedSites}`);
  for (const k of ['organisations', 'customers', 'sites', 'blocks', 'buildings', 'floors']) {
    console.log(`${(k + ':').padEnd(15)} INSERT ${r.stats[k].inserted} · UPDATE ${r.stats[k].updated}`);
  }
  if (r.skipped.length) {
    console.log('\nSkipped:');
    r.skipped.forEach((s) => console.log(`  ${s}`));
  }
  console.log('');
}

main()
  .catch((e) => { console.error('[pull_hierarchy] FAILED:', e && e.message); process.exitCode = 1; })
  .finally(async () => { try { await db.close(); } catch { /* noop */ } try { await fmDb.end(); } catch { /* noop */ } });
