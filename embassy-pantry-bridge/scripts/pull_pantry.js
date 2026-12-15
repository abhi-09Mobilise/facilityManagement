// Apply the Embassy pantry -> FM daily-aggregate sync (WRITES to the FM DB).
// Counterpart to pull_users.js. Idempotent (DELETE+INSERT per window).
//
// Run from the bridge folder (needs its .env: BRIDGE_MODE=live, EMBASSY_DB_*,
// FM_DB_*):
//     node scripts/pull_pantry.js             # apply (writes), 90-day window
//     node scripts/pull_pantry.js --days 30   # narrower window
//     node scripts/pull_pantry.js --dry       # roll back (writes nothing)
//
// Scope: Embassy pc_id EMBASSY_PANTRY_PC_ID -> FM tenant FM_TENANT_ID.

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const syncPantry = require('../src/syncPantry');
const db = require('../src/db');
const fmDb = require('../src/fmDb');

const argv = process.argv.slice(2);
const dryRun = argv.includes('--dry');
const daysIdx = argv.indexOf('--days');
const days = daysIdx >= 0 ? Number(argv[daysIdx + 1]) || 90 : Number(process.env.EMBASSY_PANTRY_SYNC_DAYS || 90);

async function main() {
  const pcId = Number(process.env.EMBASSY_PANTRY_PC_ID || 0);
  const tenantId = Number(process.env.FM_TENANT_ID || 10);
  if (!pcId) { console.error('[pull_pantry] set EMBASSY_PANTRY_PC_ID in .env first.'); process.exitCode = 1; return; }

  const r = await syncPantry.runPantrySync({ pcId, tenantId, days, dryRun });
  console.log(`\nMode: ${r.mode}   Embassy pc ${pcId} -> FM tenant ${tenantId}   ${dryRun ? '(DRY RUN — rolled back)' : '(APPLIED)'}`);
  console.log(`Window ${r.from} .. ${r.to}  =>  dayRows ${r.dayRows} · itemRows ${r.itemRows}\n`);
}

main()
  .catch((e) => { console.error('[pull_pantry] FAILED:', e && e.message); process.exitCode = 1; })
  .finally(async () => { try { await db.close(); } catch { /* noop */ } try { await fmDb.end(); } catch { /* noop */ } });
