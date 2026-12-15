// Socampus/FMS MySQL pool — the SOURCE (read-only) side of the sync.
//
// The bridge reads the Socampus `fms_db` through this pool and NEVER writes to
// it. Only instantiated when BRIDGE_MODE=live; in mock mode callers short-
// circuit to canned data before touching the DB.
//
// For Azure MySQL Flexible Server, set SOCAMPUS_DB_SSL=true and drop
// BaltimoreCyberTrustRoot.crt.pem into this folder (same as the sodexo bridge).

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

let pool = null;

function createPool() {
  if (pool) return pool;

  const ssl = String(process.env.SOCAMPUS_DB_SSL || 'false').toLowerCase() === 'true';
  const sslOpts = ssl ? loadSslOptions() : undefined;

  pool = mysql.createPool({
    host:     process.env.SOCAMPUS_DB_HOST,
    port:     Number(process.env.SOCAMPUS_DB_PORT || 3306),
    user:     process.env.SOCAMPUS_DB_USER,
    password: process.env.SOCAMPUS_DB_PASSWORD,
    database: process.env.SOCAMPUS_DB_NAME,
    waitForConnections: true,
    connectionLimit: 5,     // keep small — this is a read-only aggregator
    queueLimit: 20,
    connectTimeout: Number(process.env.SOCAMPUS_DB_TIMEOUT_MS || 8000),
    ssl: sslOpts,
    // Keep dates as strings so transformers don't have to timezone-shift.
    dateStrings: true,
  });

  return pool;
}

function loadSslOptions() {
  const caPath = path.join(__dirname, '..', 'BaltimoreCyberTrustRoot.crt.pem');
  if (!fs.existsSync(caPath)) {
    console.warn(
      '[socampus-pms-bridge] SOCAMPUS_DB_SSL=true but BaltimoreCyberTrustRoot.crt.pem not found at ' + caPath +
      ' — proceeding without pinned CA (TLS still enforced).'
    );
    return { rejectUnauthorized: true };
  }
  return {
    rejectUnauthorized: true,
    ca: fs.readFileSync(caPath, 'utf8'),
  };
}

// Thin wrapper so callers always use parameterised queries.
async function query(sql, params = []) {
  const p = createPool();
  const [rows] = await p.query(sql, params);
  return rows;
}

async function verifyConnection() {
  try {
    const rows = await query('SELECT 1 AS ok');
    if (rows && rows[0] && rows[0].ok === 1) {
      console.log('[socampus-pms-bridge] Socampus DB reachable ✓');
      return true;
    }
    console.warn('[socampus-pms-bridge] Socampus DB SELECT 1 returned unexpected row:', rows);
    return false;
  } catch (err) {
    console.error('[socampus-pms-bridge] Socampus DB unreachable:', err && err.code, err && err.message);
    return false;
  }
}

async function close() {
  if (pool) {
    await pool.end();
    pool = null;
  }
}

module.exports = { query, verifyConnection, close };
