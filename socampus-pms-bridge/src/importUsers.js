// Socampus users -> PMS users importer (runs INSIDE the bridge, after the
// org-hierarchy sync so organisations already exist to attach users to).
//
// READS Socampus `users` (read-only) and WRITES PMS `users`. Idempotent: keyed
// on `users.external_id` = 'socampus:' + the Socampus user id (the convention
// FMS migration 054 added; globally unique), so a daily run UPSERTS, never
// duplicates.
//
// Scope: users in the entitled Socampus tenant attached to one of the orgs we
// synced. Org resolution: Socampus users.organisation_id -> the PMS organisation
// whose source_ref equals it.
//
// Auth: these are SSO-only accounts (Socampus -> PMS). We set a NON-bcrypt
// random string as the password so local login always fails — the user can only
// arrive via the shared-JWT SSO path, which matches on email.

const crypto = require('crypto');
const pmsDb = require('./pmsDb');          // PMS write
const socampusRead = require('./socampusRead'); // Socampus read

function currentMode() {
  return String(process.env.BRIDGE_MODE || 'mock').toLowerCase() === 'live' ? 'live' : 'mock';
}

// Deliberately NOT a valid bcrypt hash → bcrypt.compare() returns false, so
// there is no local password that can log into these accounts.
function unusablePassword() {
  return '!socampus-sso-nologin-' + crypto.randomBytes(24).toString('hex');
}

// Socampus user ids are namespaced in PMS's (globally-unique) users.external_id
// so they can never collide with PMS-native ids or another source's ids. SSO
// still matches on email, so this prefix is internal to the sync's idempotency.
const EXT = (id) => 'socampus:' + id;

async function findByExternalId(conn, externalId) {
  const [rows] = await conn.execute(
    'SELECT id FROM `users` WHERE external_id = ? LIMIT 1',
    [String(externalId)]
  );
  return rows.length ? rows[0].id : null;
}

// Globally-unique username: prefer email, else scp-<id>, else scp-<id>-<rand>.
async function pickUsername(conn, email, extId) {
  const tryList = [];
  if (email) tryList.push(email);
  tryList.push('scp-' + extId);
  for (const c of tryList) {
    const [rows] = await conn.execute('SELECT id FROM `users` WHERE username = ? LIMIT 1', [c]);
    if (rows.length === 0) return c;
  }
  return 'scp-' + extId + '-' + crypto.randomBytes(3).toString('hex');
}

async function upsertUser(conn, tenantId, organisationId, e, stats) {
  // Without an email these accounts can't SSO, so import them inactive.
  const effStatus = e.email ? e.status : 0;
  const existing = await findByExternalId(conn, EXT(e.id));

  if (existing) {
    await conn.execute(
      'UPDATE `users` SET tenant_id = ?, organisation_id = ?, email = ?, name = ?, lname = ?, ' +
      '       mobile = ?, designation = ?, status = ?, is_approved = ? WHERE id = ?',
      [tenantId, organisationId, e.email, e.name, e.lname, e.mobile, e.designation, effStatus, e.is_approved, existing]
    );
    stats.updated++;
    return existing;
  }

  const username = await pickUsername(conn, e.email, e.id);
  await conn.execute(
    'INSERT INTO `users` ' +
    '  (external_id, tenant_id, organisation_id, username, password, name, lname, email, mobile, designation, role, status, is_approved) ' +
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'employee', ?, ?)",
    [EXT(e.id), tenantId, organisationId, username, unusablePassword(), e.name, e.lname, e.email, e.mobile, e.designation, effStatus, e.is_approved]
  );
  stats.inserted++;
}

// pl/org resolution map: Socampus organisation id -> PMS organisation id, from
// the orgs the hierarchy sync wrote under this PMS tenant.
async function orgMap(tenantId) {
  const orgRows = await pmsDb.query(
    "SELECT id, source_ref FROM `organisations` WHERE tenant_id = ? AND source_system = 'socampus' AND source_ref IS NOT NULL",
    [tenantId]
  );
  return new Map(orgRows.map((o) => [Number(o.source_ref), o.id]));
}

/**
 * Pull Socampus users for `orgId` and upsert into PMS tenant `tenantId`.
 * dryRun rolls back (writes nothing). Returns a summary.
 */
async function runImport({ orgId, tenantId, dryRun = false } = {}) {
  const users = currentMode() === 'mock' ? socampusRead.mockUsers(orgId) : await socampusRead.fetchUsersLive(orgId);
  const srcToPms = await orgMap(tenantId);

  const stats = { inserted: 0, updated: 0, skipped: 0 };
  const skipped = [];

  const conn = await pmsDb.getConnection();
  try {
    await conn.beginTransaction();
    for (const e of users) {
      const pmsOrg = srcToPms.get(e.org_src_id) || null;
      if (!pmsOrg) {
        stats.skipped++;
        if (skipped.length < 50) skipped.push(`user ${e.id} (${e.email || 'no-email'}) — org ${e.org_src_id} is not a synced PMS org`);
        continue;
      }
      await upsertUser(conn, tenantId, pmsOrg, e, stats);
    }
    if (dryRun) await conn.rollback();
    else await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }

  return { orgId, tenantId, dryRun, mode: currentMode(), fetched: users.length, stats, skipped };
}

// READ-ONLY preview: who WOULD sync + insert-vs-update, without writing.
async function previewUsers({ orgId, tenantId } = {}) {
  const users = currentMode() === 'mock' ? socampusRead.mockUsers(orgId) : await socampusRead.fetchUsersLive(orgId);
  const srcToPms = await orgMap(tenantId);

  const out = [];
  const skippedList = [];
  let toInsert = 0, toUpdate = 0;

  for (const e of users) {
    const pmsOrg = srcToPms.get(e.org_src_id) || null;
    if (!pmsOrg) {
      skippedList.push({ external_id: e.id, email: e.email, org_src_id: e.org_src_id, reason: 'org not a synced PMS org' });
      continue;
    }
    const existing = await pmsDb.query('SELECT id FROM `users` WHERE external_id = ? LIMIT 1', ['socampus:' + e.id]);
    const action = existing.length ? 'update' : 'insert';
    if (action === 'insert') toInsert++; else toUpdate++;
    out.push({
      external_id: e.id, email: e.email, name: e.name, lname: e.lname,
      designation: e.designation, org_src_id: e.org_src_id, organisation_id: pmsOrg,
      status: e.email ? e.status : 0, action,
    });
  }

  return { orgId, tenantId, mode: currentMode(), fetched: users.length, toInsert, toUpdate, skipped: skippedList.length, skippedList, users: out };
}

module.exports = { runImport, previewUsers };
