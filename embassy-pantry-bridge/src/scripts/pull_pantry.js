// Apply the Embassy -> FM pantry sync (WRITES to the FM DB): pantry rooms (with
// floor), their current menus and the rooms each pantry serves. Idempotent
// (UPSERT on source_ref), so re-running is safe.
//
// Run from the bridge folder (needs its .env: BRIDGE_MODE=live, EMBASSY_DB_*,
// FM_DB_*):
//     node src/scripts/pull_pantry.js          # apply (writes)
//     node src/scripts/pull_pantry.js --dry    # roll back (writes nothing)
//
// Scope defaults to Embassy org_id 13 -> FM tenant 10 (override via
// EMBASSY_ORG_ID / FM_TENANT_ID in .env).

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });

const importPantry = require('../importPantry');
const db = require('../db');
const fmDb = require('../fmDb');

const dryRun = process.argv.includes('--dry');

async function main() {
  const orgId = Number(process.env.EMBASSY_ORG_ID || 13);
  const tenantId = Number(process.env.FM_TENANT_ID || 10);

  const r = await importPantry.runImport({ orgId, tenantId, dryRun });

  console.log(`\nMode: ${r.mode}   Embassy org ${orgId} -> FM tenant ${tenantId}   ${dryRun ? '(DRY RUN — rolled back)' : '(APPLIED)'}`);
  console.log(`Fetched: pantries=${r.fetched.pantries} menuItems=${r.fetched.menuItems} servedRooms=${r.fetched.locations}`);
  console.log(`Pantries:     INSERT ${r.stats.pantries.inserted} · UPDATE ${r.stats.pantries.updated} · SKIP ${r.stats.pantries.skipped}`);
  console.log(`Menu items:   INSERT ${r.stats.menuItems.inserted} · UPDATE ${r.stats.menuItems.updated} · DEACTIVATED ${r.stats.menuItems.deactivated}`);
  console.log(`Served rooms: INSERT ${r.stats.locations.inserted} · UPDATE ${r.stats.locations.updated} · DEACTIVATED ${r.stats.locations.deactivated}`);
  if (r.skipped.length) {
    console.log('\nSkipped:');
    r.skipped.forEach((s) => console.log(`  ${s}`));
  }
  console.log('');
}

main()
  .catch((e) => { console.error('[pull_pantry] FAILED:', e && e.message); process.exitCode = 1; })
  .finally(async () => { try { await db.close(); } catch { /* noop */ } try { await fmDb.end(); } catch { /* noop */ } });
