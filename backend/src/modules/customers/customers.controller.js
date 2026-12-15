// Customers CRUD — the level between Organisation and Site (migration 060).
//
// Embassy calls this "Customer master" (0_org_pl); sites (profit centers) hang
// under a customer. Scoping follows the rest of the masters:
//   super_admin   any tenant (?tenant_id=), any org (?organisation_id=)
//   tenant_admin  own tenant, any org
//   org_admin     own org only (read + create/update inside it)
//   customer_admin own customer only (read; may edit its name/logo)

const { query, execute } = require('../../db/pool');
const { ok, created, fail } = require('../../utils/response');
const asyncHandler = require('../../utils/asyncHandler');
const { intOrNull, effectiveTenantId, assertOwnership } = require('../../utils/tenantScope');
const { effectiveOrgId, scopeOrgWhere } = require('../../utils/orgScope');
const { isCustomerScoped, scopeCustomerWhere } = require('../../utils/customerScope');

exports.list = asyncHandler(async function (req, res) {
  const limit  = Math.max(1, Math.min(200, parseInt(req.query.limit || '50', 10)));
  const page   = Math.max(1, parseInt(req.query.page  || '1', 10));
  const offset = (page - 1) * limit;

  const where = ['c.trash = 0'];
  const params = [];

  if (req.user.role === 'super_admin') {
    const tid = intOrNull(req.query.tenant_id);
    if (tid !== null) { where.push('c.tenant_id = ?'); params.push(tid); }
  } else {
    where.push('c.tenant_id = ?');
    params.push(req.user.tenant_id);
  }

  const orgScope = scopeOrgWhere(req, 'c.organisation_id');
  if (orgScope.sql) { where.push(orgScope.sql.replace(/^\s*AND\s+/, '')); params.push(...orgScope.params); }

  const custScope = scopeCustomerWhere(req, 'c.id');
  if (custScope.sql) { where.push(custScope.sql.replace(/^\s*AND\s+/, '')); params.push(...custScope.params); }

  const qRaw = String(req.query.q || '').trim();
  if (qRaw) {
    const like = '%' + qRaw.replace(/[%_]/g, '\\$&') + '%';
    where.push('(c.name LIKE ? OR c.code LIKE ?)');
    params.push(like, like);
  }
  const whereSql = where.join(' AND ');

  const total = (await query('SELECT COUNT(*) cnt FROM `customers` c WHERE ' + whereSql, params))[0].cnt;
  const rows = await query(
    'SELECT c.id, c.tenant_id, c.organisation_id, c.name, c.code, c.logo_url, c.status, c.source_system, c.created_at, ' +
    '       t.name AS tenant_name, o.name AS organisation_name, ' +
    '       (SELECT COUNT(*) FROM `sites` s WHERE s.customer_id = c.id AND s.trash = 0) AS site_count ' +
    '  FROM `customers` c ' +
    '  LEFT JOIN `tenants` t ON t.id = c.tenant_id ' +
    '  LEFT JOIN `organisations` o ON o.id = c.organisation_id ' +
    ' WHERE ' + whereSql +
    ` ORDER BY c.name LIMIT ${limit} OFFSET ${offset}`,
    params
  );
  return ok(res, { data: rows, total, current_page: page, per_page: limit });
});

// Row-level access for a single customer: tenant, then org, then customer.
function mayAccess(req, row) {
  const role = req.user.role;
  if (role === 'super_admin') return true;
  if (row.tenant_id !== req.user.tenant_id) return false;
  if (role === 'tenant_admin') return true;
  if (row.organisation_id !== req.user.organisation_id) return false;
  if (isCustomerScoped(req)) return row.id === req.user.customer_id;
  return true;
}

exports.getOne = asyncHandler(async function (req, res) {
  const id = intOrNull(req.params.id);
  if (id === null) return fail(res, 'Invalid id', 400);
  const r = await assertOwnership(req, 'customers', id);
  if (!r.ok) return fail(res, r.msg, r.status);
  if (!mayAccess(req, r.row)) return fail(res, 'Forbidden', 403);
  return ok(res, r.row);
});

exports.create = asyncHandler(async function (req, res) {
  const b = req.body || {};
  const name = String(b.name || '').trim();
  if (!name) return fail(res, 'name is required', 422);

  let tenantId = effectiveTenantId(req, b.tenant_id);
  let organisationId = effectiveOrgId(req, b.organisation_id);

  if (tenantId === null && organisationId !== null) {
    const orgRow = await query('SELECT id, tenant_id FROM `organisations` WHERE id = ? AND trash = 0 LIMIT 1', [organisationId]);
    if (orgRow.length === 0) return fail(res, 'organisation_id is not valid', 422);
    tenantId = orgRow[0].tenant_id;
  }
  if (tenantId === null) return fail(res, 'tenant_id is required', 422);
  if (organisationId === null) {
    const def = await query("SELECT id FROM `organisations` WHERE tenant_id = ? AND slug = 'default' AND trash = 0 LIMIT 1", [tenantId]);
    if (def.length === 0) return fail(res, 'organisation_id is required (no default org for tenant)', 422);
    organisationId = def[0].id;
  }
  const orgCheck = await query('SELECT id FROM `organisations` WHERE id = ? AND tenant_id = ? AND trash = 0 LIMIT 1', [organisationId, tenantId]);
  if (orgCheck.length === 0) return fail(res, 'organisation_id is not valid for this tenant', 422);

  const r = await execute(
    'INSERT INTO `customers` (tenant_id, organisation_id, name, code, logo_url, status) VALUES (?, ?, ?, ?, ?, ?)',
    [tenantId, organisationId, name, b.code || null, b.logo_url || null, b.status === 0 || b.status === '0' ? 0 : 1]
  );
  return created(res, { id: r.insertId }, 'Customer created');
});

exports.update = asyncHandler(async function (req, res) {
  const id = intOrNull(req.params.id);
  if (id === null) return fail(res, 'Invalid id', 400);
  const r = await assertOwnership(req, 'customers', id);
  if (!r.ok) return fail(res, r.msg, r.status);
  if (!mayAccess(req, r.row)) return fail(res, 'Forbidden', 403);

  const b = req.body || {};
  // customer_admin may rename / re-logo their own customer, nothing else.
  const statusPatch = isCustomerScoped(req) ? null : intOrNull(b.status);
  const codePatch = isCustomerScoped(req) ? null : (b.code || null);
  await execute(
    'UPDATE `customers` SET name = COALESCE(?, name), code = COALESCE(?, code), ' +
    '       logo_url = COALESCE(?, logo_url), status = COALESCE(?, status) WHERE id = ?',
    [b.name ? String(b.name).trim() : null, codePatch, b.logo_url || null, statusPatch, id]
  );
  return ok(res, null, 'Customer updated');
});

exports.remove = asyncHandler(async function (req, res) {
  const id = intOrNull(req.params.id);
  if (id === null) return fail(res, 'Invalid id', 400);
  const r = await assertOwnership(req, 'customers', id);
  if (!r.ok) return fail(res, r.msg, r.status);

  const usage = (await query('SELECT COUNT(*) AS cnt FROM `sites` WHERE customer_id = ? AND trash = 0', [id]))[0].cnt;
  if (usage > 0) {
    return fail(res, 'Cannot delete: this customer has ' + usage + ' site(s). Move or delete those first.', 409);
  }
  await execute('UPDATE `customers` SET trash = 1, status = 0 WHERE id = ?', [id]);
  return ok(res, null, 'Customer deleted');
});
