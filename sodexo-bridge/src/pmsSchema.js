// Guard: this bridge writes the PMS schema, so refuse to run against anything
// else (e.g. an FM / Socampus fms_db left in FM_DB_* from the FM bridge's .env).
// PMS is recognised by users.organisation_id (PMS migration 050) and an "active"
// flag on each hierarchy table.
//
// The "active" column name differs across schemas: PMS migration 048 introduced
// `is_active`, but a given DB / table may still carry the older `status`. Rather
// than hardcode one, we DETECT which column each hierarchy table actually has
// (preferring is_active) so the importer writes the right one — and fail loudly
// if a table has neither.

let verified = false;
let activeCols = null;

async function columnExists(conn, table, column) {
  const [rows] = await conn.execute(
    "SELECT COUNT(*) AS n FROM information_schema.COLUMNS " +
    " WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?",
    [table, column]
  );
  return Number(rows[0].n) > 0;
}

// For each hierarchy table, which "active" column does THIS db have?
// Returns e.g. { organisations:'is_active', buildings:'status', floors:'status' }.
// Cached after the first detect. Values come from a fixed allowlist
// (is_active|status), so interpolating them into SQL is safe.
async function detectActiveColumns(conn) {
  if (activeCols) return activeCols;
  const out = {};
  for (const table of ['organisations', 'buildings', 'floors']) {
    if (await columnExists(conn, table, 'is_active')) out[table] = 'is_active';
    else if (await columnExists(conn, table, 'status')) out[table] = 'status';
    else {
      throw new Error(
        `Table \`${table}\` has neither \`is_active\` nor \`status\` in FM_DB_NAME — ` +
        'this is not a recognised PMS/FM schema. Point FM_DB_* at the PMS database ' +
        'and run its migrations.'
      );
    }
  }
  activeCols = out;
  return out;
}

async function assertPmsSchema(conn) {
  if (verified) return;
  const [rows] = await conn.execute(
    "SELECT (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'organisation_id') AS user_org, " +
    "       DATABASE() AS db"
  );
  const r = rows[0];
  if (!Number(r.user_org)) {
    throw new Error(
      `FM_DB_NAME=${r.db} is not a PMS database (needs users.organisation_id — PMS migration 050). ` +
      'Point FM_DB_* at the PMS database and run "npm run migrate" in the PMS backend.'
    );
  }
  // Validates every hierarchy table has an active column, and caches the map.
  await detectActiveColumns(conn);
  verified = true;
}

module.exports = { assertPmsSchema, detectActiveColumns };
