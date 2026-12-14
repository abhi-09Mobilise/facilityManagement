// Preview which Sodexo employees would be pulled into the FM DB.
// READ-ONLY: queries Sodexo (1_user_master + 1_usr_pl_map) and FM
// (organisations) but writes NOTHING. Prints the list + insert/update plan.
//
// Run from the bridge folder (needs its .env: BRIDGE_MODE=live, SODEXO_DB_*,
// FM_DB_*):
//     node scripts/preview_users.js
//     node scripts/preview_users.js --json     # machine-readable
//
// Scope: ALL Sodexo orgs discovered in the DB -> one FM tenant (FM_TENANT_ID),
// or a single org if SODEXO_ORG_ID is pinned.

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const importUsers = require('../src/importUsers');
const { resolveOrgIds, currentMode } = require('../src/orgScope');
const db = require('../src/db');
const fmDb = require('../src/fmDb');

const asJson = process.argv.includes('--json');

function pad(v, n) { return String(v == null ? '' : v).slice(0, n).padEnd(n); }

async function main() {
  const tenantId = Number(process.env.FM_TENANT_ID || 10);
  const orgIds = await resolveOrgIds();

  // Preview each org, then merge into one view (totals + combined lists) so the
  // output mirrors the single-tenant target the sync writes into.
  const merged = {
    mode: currentMode(), orgIds, fetched: 0, toInsert: 0, toUpdate: 0,
    skipped: 0, skippedList: [], users: [],
  };
  for (const orgId of orgIds) {
    const r = await importUsers.previewUsers({ orgId, tenantId });
    merged.fetched += r.fetched; merged.toInsert += r.toInsert; merged.toUpdate += r.toUpdate;
    merged.skipped += r.skipped;
    r.skippedList.forEach((s) => merged.skippedList.push({ ...s, org_id: orgId }));
    r.users.forEach((u) => merged.users.push({ ...u, org_id: orgId }));
  }

  if (asJson) { console.log(JSON.stringify(merged, null, 2)); return; }

  console.log(`\nMode: ${merged.mode}   ${orgIds.length} org(s) [${orgIds.join(', ')}] -> FM tenant ${tenantId}`);
  console.log(`Fetched ${merged.fetched} employee(s)  =>  INSERT ${merged.toInsert} · UPDATE ${merged.toUpdate} · SKIP ${merged.skipped}\n`);

  console.log(`${pad('ACTION', 7)} ${pad('ORG', 5)} ${pad('EXT_ID', 7)} ${pad('EMAIL', 34)} ${pad('NAME', 22)} ${pad('PL', 5)} FMORG`);
  console.log('-'.repeat(90));
  for (const u of merged.users) {
    console.log(
      `${pad(u.action, 7)} ${pad(u.org_id, 5)} ${pad(u.external_id, 7)} ${pad(u.email || '(no email)', 34)} ` +
      `${pad([u.name, u.lname].filter(Boolean).join(' '), 22)} ${pad(u.pl_id, 5)} ${u.organisation_id}`
    );
  }
  if (merged.skippedList.length) {
    console.log(`\nSkipped ${merged.skippedList.length} (pl not under a synced FM org):`);
    merged.skippedList.slice(0, 50).forEach((s) => console.log(`  [org ${s.org_id}] user ${s.external_id} (${s.email || 'no-email'}) — pl ${s.pl_id}`));
    if (merged.skippedList.length > 50) console.log(`  …and ${merged.skippedList.length - 50} more`);
  }
  console.log('\n(Nothing was written — this is a preview. Run the daily sync / POST /org/import?only=users to apply.)\n');
}

main()
  .catch((e) => { console.error('[preview_users] FAILED:', e && e.message); process.exitCode = 1; })
  .finally(async () => { try { await db.close(); } catch { /* noop */ } try { await fmDb.end(); } catch { /* noop */ } });
