// Admin-only seed — creates (or refreshes) the single super admin login and
// nothing else. Use this when you want a usable account on a fresh / empty DB
// without the ~16k demo rows that scripts/seed.js inserts.
//
//   Username: superadmin
//   Password: password@1k
//
// Both overridable via env:  SUPER_ADMIN_USERNAME, SUPER_ADMIN_PASSWORD
//
// Idempotent AND self-healing: if the user already exists, its password / role
// / active flags are reset to the known values, so re-running always leaves you
// with working credentials. Hits whatever DB backend/src/config points at
// (DB_HOST/DB_NAME in .env) — mind which environment that is before running.
//
// Run with:  node scripts/seed-admin.js

const bcrypt = require('bcryptjs');
const mysql = require('mysql2/promise');
const config = require('../src/config');

const USERNAME = process.env.SUPER_ADMIN_USERNAME || 'superadmin';
const PASSWORD = process.env.SUPER_ADMIN_PASSWORD || 'password@1k';
const EMAIL    = process.env.SUPER_ADMIN_EMAIL    || 'admin@super.com';

async function main() {
  const conn = await mysql.createConnection({
    host: config.db.host,
    port: config.db.port,
    user: config.db.user,
    password: config.db.password,
    database: config.db.database,
    multipleStatements: false,
  });

  console.log('Seeding super admin into ' + config.db.host + ':' + config.db.port + '/' + config.db.database);

  // bcrypt cost 10 — same as scripts/seed.js and the app's login hashing.
  const pwHash = await bcrypt.hash(PASSWORD, 10);

  // super_admin rows have NO tenant/organisation (they're cross-tenant).
  const [existing] = await conn.execute(
    'SELECT id FROM users WHERE username = ? LIMIT 1',
    [USERNAME]
  );

  if (existing.length > 0) {
    const id = existing[0].id;
    await conn.execute(
      'UPDATE users SET password = ?, email = ?, role = \'super_admin\', ' +
      'status = 1, is_approved = 1, trash = 0 WHERE id = ?',
      [pwHash, EMAIL, id]
    );
    console.log('  updated existing super admin: id=' + id);
  } else {
    const [res] = await conn.execute(
      'INSERT INTO users (tenant_id, organisation_id, username, password, name, lname, email, ' +
      'role, status, is_approved) ' +
      'VALUES (NULL, NULL, ?, ?, \'Super\', \'Admin\', ?, \'super_admin\', 1, 1)',
      [USERNAME, pwHash, EMAIL]
    );
    console.log('  created super admin: id=' + res.insertId);
  }

  await conn.end();
  console.log('\nDone.');
  console.log('Login → ' + USERNAME + ' / ' + PASSWORD);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
