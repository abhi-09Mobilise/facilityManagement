// Preview which Socampus users would be pulled into the PMS DB.
// READ-ONLY: queries Socampus (users) and PMS (organisations) but writes
// NOTHING. Prints the list + insert/update plan.
//
// Run from the bridge folder (needs its .env: BRIDGE_MODE=live, SOCAMPUS_DB_*,
// SOCAMPUS_TENANT_ID, PMS_DB_*, PMS_TENANT_ID):
//     node scripts/preview_users.js
//     node scripts/preview_users.js --json     # machine-readable
//
// Scope: ALL Socampus orgs discovered in the entitled tenant -> one PMS tenant
// (PMS_TENANT_ID), or a single org if SOCAMPUS_ORG_ID is pinned.

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const importUsers = require('../src/importUsers');
const { resolveOrgIds, currentMode } = require('../src/orgScope');
const socampusDb = require('../src/socampusDb');
const pmsDb = require('../src/pmsDb');

const asJson = process.argv.includes('--json');

function pad(v, n) { return String(v == null ? '' : v).slice(0, n).padEnd(n); }

async function main() {
  const tenantId = Number(process.env.PMS_TENANT_ID || 0);
  if (!tenantId) throw new Error('PMS_TENANT_ID is not set');
  const orgIds = await resolveOrgIds();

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

  console.log(`\nMode: ${merged.mode}   ${orgIds.length} org(s) [${orgIds.join(', ')}] -> PMS tenant ${tenantId}`);
  console.log(`Fetched ${merged.fetched} user(s)  =>  INSERT ${merged.toInsert} · UPDATE ${merged.toUpdate} · SKIP ${merged.skipped}\n`);

  console.log(`${pad('ACTION', 7)} ${pad('ORG', 6)} ${pad('EXT_ID', 8)} ${pad('EMAIL', 34)} ${pad('NAME', 22)} PMSORG`);
  console.log('-'.repeat(90));
  for (const u of merged.users) {
    console.log(
      `${pad(u.action, 7)} ${pad(u.org_id, 6)} ${pad(u.external_id, 8)} ${pad(u.email || '(no email)', 34)} ` +
      `${pad([u.name, u.lname].filter(Boolean).join(' '), 22)} ${u.organisation_id}`
    );
  }
  if (merged.skippedList.length) {
    console.log(`\nSkipped ${merged.skippedList.length} (org not under a synced PMS org):`);
    merged.skippedList.slice(0, 50).forEach((s) => console.log(`  [org ${s.org_id}] user ${s.external_id} (${s.email || 'no-email'}) — org ${s.org_src_id}`));
    if (merged.skippedList.length > 50) console.log(`  …and ${merged.skippedList.length - 50} more`);
  }
  console.log('\n(Nothing was written — this is a preview. Run the daily sync / POST /org/import?only=users to apply.)\n');
}

main()
  .catch((e) => { console.error('[preview_users] FAILED:', e && e.message); process.exitCode = 1; })
  .finally(async () => { try { await socampusDb.close(); } catch { /* noop */ } try { await pmsDb.end(); } catch { /* noop */ } });
