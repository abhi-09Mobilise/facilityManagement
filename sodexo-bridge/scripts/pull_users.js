// Apply the Sodexo -> FM employee sync (WRITES to the FM DB). This is the
// write counterpart to preview_users.js. Idempotent (UPSERT on external_id),
// so re-running is safe.
//
// Run from the bridge folder (needs its .env: BRIDGE_MODE=live, SODEXO_DB_*,
// FM_DB_*):
//     node scripts/pull_users.js          # apply (writes)
//     node scripts/pull_users.js --dry    # roll back (writes nothing)
//
// Scope: ALL Sodexo orgs discovered in the DB -> one FM tenant (FM_TENANT_ID),
// or a single org if SODEXO_ORG_ID is pinned. Assumes the hierarchy for those
// orgs is already synced (run POST /org/import or the daily cron first), since
// users attach to existing FM organisations.

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const importUsers = require('../src/importUsers');
const { resolveOrgIds, currentMode } = require('../src/orgScope');
const db = require('../src/db');
const fmDb = require('../src/fmDb');

const dryRun = process.argv.includes('--dry');

async function main() {
  const tenantId = Number(process.env.FM_TENANT_ID || 10);
  const orgIds = await resolveOrgIds();

  let fetched = 0, inserted = 0, updated = 0, skipped = 0;
  const allSkips = [];
  for (const orgId of orgIds) {
    const r = await importUsers.runImport({ orgId, tenantId, dryRun });
    fetched += r.fetched; inserted += r.stats.inserted; updated += r.stats.updated; skipped += r.stats.skipped;
    r.skipped.forEach((s) => allSkips.push(`[org ${orgId}] ${s}`));
    console.log(`  org ${orgId}: fetched ${r.fetched} => INSERT ${r.stats.inserted} · UPDATE ${r.stats.updated} · SKIP ${r.stats.skipped}`);
  }

  console.log(`\nMode: ${currentMode()}   ${orgIds.length} org(s) -> FM tenant ${tenantId}   ${dryRun ? '(DRY RUN — rolled back)' : '(APPLIED)'}`);
  console.log(`Totals: fetched ${fetched}  =>  INSERT ${inserted} · UPDATE ${updated} · SKIP ${skipped}`);
  if (allSkips.length) {
    console.log(`\nSkipped:`);
    allSkips.forEach((s) => console.log(`  ${s}`));
  }
  console.log('');
}

main()
  .catch((e) => { console.error('[pull_users] FAILED:', e && e.message); process.exitCode = 1; })
  .finally(async () => { try { await db.close(); } catch { /* noop */ } try { await fmDb.end(); } catch { /* noop */ } });
