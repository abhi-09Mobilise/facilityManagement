// PMS MySQL pool — the DESTINATION (write) side of the sync.
//
// The bridge reads Socampus via socampusDb.js (read-only) and WRITES the org
// hierarchy + users into the PMS database through this pool. The bridge host
// therefore needs network access to the PMS MySQL and PMS_DB_* credentials in
// .env. PMS uses the same schema as FMS (organisations / sites / buildings /
// floors / users with source_system + source_ref + external_id), so the write
// statements are identical to the FMS write layer.

const mysql = require('mysql2/promise');

let pool = null;

function createPool() {
  if (pool) return pool;
  pool = mysql.createPool({
    host:     process.env.PMS_DB_HOST || '127.0.0.1',
    port:     Number(process.env.PMS_DB_PORT || 3306),
    user:     process.env.PMS_DB_USER,
    password: process.env.PMS_DB_PASSWORD,
    database: process.env.PMS_DB_NAME,
    waitForConnections: true,
    connectionLimit: Number(process.env.PMS_DB_CONNECTION_LIMIT || 4),
    queueLimit: 20,
    connectTimeout: Number(process.env.PMS_DB_TIMEOUT_MS || 8000),
    dateStrings: true,
    multipleStatements: false,
  });
  return pool;
}

async function getConnection() {
  return createPool().getConnection();
}

async function query(sql, params = []) {
  const [rows] = await createPool().query(sql, params);
  return rows;
}

async function verifyConnection() {
  try {
    const rows = await query('SELECT 1 AS ok');
    if (rows && rows[0] && rows[0].ok === 1) {
      console.log('[socampus-pms-bridge] PMS DB reachable ✓');
      return true;
    }
    return false;
  } catch (err) {
    console.error('[socampus-pms-bridge] PMS DB unreachable:', err && err.code, err && err.message);
    return false;
  }
}

async function end() {
  if (pool) { await pool.end(); pool = null; }
}

module.exports = { getConnection, query, verifyConnection, end };
