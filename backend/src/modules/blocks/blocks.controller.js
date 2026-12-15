// Blocks CRUD — the level between Site and Building (migration 060).
//
// Embassy: 0_org_pc_block. A block belongs to exactly one site; buildings and
// floors may point at a block (nullable, so pre-existing rows keep working).
// Scoping: tenant via the site, org via the site's organisation, customer via
// the site's customer (customer_admin).

const { query, execute } = require('../../db/pool');
const { ok, created, fail } = require('../../utils/response');
const asyncHandler = require('../../utils/asyncHandler');
const { intOrNull, assertOwnership } = require('../../utils/tenantScope');
const { scopeOrgWhere } = require('../../utils/orgScope');
const { scopeCustomerWhere, assertSiteCustomer } = require('../../utils/customerScope');

exports.list = asyncHandler(async function (req, res) {
  const limit  = Math.max(1, Math.min(200, parseInt(req.query.limit || '100', 10)));
  const page   = Math.max(1, parseInt(req.query.page  || '1', 10));
  const offset = (page - 1) * limit;

  const where = ['b.trash = 0'];
  const params = [];

  if (req.user.role === 'super_admin') {
    const tid = intOrNull(req.query.tenant_id);
    if (tid !== null) { where.push('b.tenant_id = ?'); params.push(tid); }
  } else {
    where.push('b.tenant_id = ?');
    params.push(req.user.tenant_id);
  }

  const siteId = intOrNull(req.query.site_id);
  if (siteId !== null) { where.push('b.site_id = ?'); params.push(siteId); }

  const orgScope = scopeOrgWhere(req, 's.organisation_id');
  if (orgScope.sql) { where.push(orgScope.sql.replace(/^\s*AND\s+/, '')); params.push(...orgScope.params); }
  const custScope = scopeCustomerWhere(req, 's.customer_id');
  if (custScope.sql) { where.push(custScope.sql.replace(/^\s*AND\s+/, '')); params.push(...custScope.params); }

  const qRaw = String(req.query.q || '').trim();
  if (qRaw) {
    const like = '%' + qRaw.replace(/[%_]/g, '\\$&') + '%';
    where.push('(b.name LIKE ? OR b.code LIKE ?)');
    params.push(like, like);
  }
  const whereSql = where.join(' AND ');

  const total = (await query(
    'SELECT COUNT(*) cnt FROM `blocks` b LEFT JOIN `sites` s ON s.id = b.site_id WHERE ' + whereSql, params
  ))[0].cnt;
  const rows = await query(
    'SELECT b.id, b.tenant_id, b.site_id, b.name, b.code, b.status, b.source_system, b.created_at, ' +
    '       s.name AS site_name, s.organisation_id, s.customer_id, ' +
    '       (SELECT COUNT(*) FROM `buildings` bu WHERE bu.block_id = b.id AND bu.trash = 0) AS building_count ' +
    '  FROM `blocks` b ' +
    '  LEFT JOIN `sites` s ON s.id = b.site_id ' +
    ' WHERE ' + whereSql +
    ` ORDER BY s.name, b.name LIMIT ${limit} OFFSET ${offset}`,
    params
  );
  return ok(res, { data: rows, total, current_page: page, per_page: limit });
});

// Load the parent site and apply tenant / org / customer checks for writes.
async function parentSite(req, siteId) {
  const site = await assertOwnership(req, 'sites', siteId);
  if (!site.ok) return site;
  const role = req.user.role;
  if (role !== 'super_admin' && role !== 'tenant_admin') {
    if (site.row.organisation_id !== req.user.organisation_id) {
      return { ok: false, status: 403, msg: 'Forbidden: site belongs to a different organisation' };
    }
  }
  const c = await assertSiteCustomer(req, siteId);
  if (!c.ok) return c;
  return site;
}

exports.getOne = asyncHandler(async function (req, res) {
  const id = intOrNull(req.params.id);
  if (id === null) return fail(res, 'Invalid id', 400);
  const r = await assertOwnership(req, 'blocks', id);
  if (!r.ok) return fail(res, r.msg, r.status);
  const site = await parentSite(req, r.row.site_id);
  if (!site.ok) return fail(res, site.msg, site.status);
  return ok(res, { ...r.row, site_name: site.row.name, organisation_id: site.row.organisation_id, customer_id: site.row.customer_id });
});

exports.create = asyncHandler(async function (req, res) {
  const b = req.body || {};
  const name = String(b.name || '').trim();
  if (!name) return fail(res, 'name is required', 422);
  const siteId = intOrNull(b.site_id);
  if (siteId === null) return fail(res, 'site_id is required', 422);

  const site = await parentSite(req, siteId);
  if (!site.ok) return fail(res, site.msg, site.status);

  const r = await execute(
    'INSERT INTO `blocks` (tenant_id, site_id, name, code, status) VALUES (?, ?, ?, ?, ?)',
    [site.row.tenant_id, site.row.id, name, b.code || null, b.status === 0 || b.status === '0' ? 0 : 1]
  );
  return created(res, { id: r.insertId }, 'Block created');
});

exports.update = asyncHandler(async function (req, res) {
  const id = intOrNull(req.params.id);
  if (id === null) return fail(res, 'Invalid id', 400);
  const r = await assertOwnership(req, 'blocks', id);
  if (!r.ok) return fail(res, r.msg, r.status);
  const site = await parentSite(req, r.row.site_id);
  if (!site.ok) return fail(res, site.msg, site.status);

  const b = req.body || {};
  // Moving a block to another site is deliberately not supported here.
  await execute(
    'UPDATE `blocks` SET name = COALESCE(?, name), code = COALESCE(?, code), status = COALESCE(?, status) WHERE id = ?',
    [b.name ? String(b.name).trim() : null, b.code || null, intOrNull(b.status), id]
  );
  return ok(res, null, 'Block updated');
});

exports.remove = asyncHandler(async function (req, res) {
  const id = intOrNull(req.params.id);
  if (id === null) return fail(res, 'Invalid id', 400);
  const r = await assertOwnership(req, 'blocks', id);
  if (!r.ok) return fail(res, r.msg, r.status);

  const usage = (await query(
    'SELECT (SELECT COUNT(*) FROM `buildings` WHERE block_id = ? AND trash = 0) + ' +
    '       (SELECT COUNT(*) FROM `floors`    WHERE block_id = ? AND trash = 0) AS cnt',
    [id, id]
  ))[0].cnt;
  if (usage > 0) {
    return fail(res, 'Cannot delete: this block still has ' + usage + ' building(s)/floor(s). Move or delete those first.', 409);
  }
  await execute('UPDATE `blocks` SET trash = 1, status = 0 WHERE id = ?', [id]);
  return ok(res, null, 'Block deleted');
});
