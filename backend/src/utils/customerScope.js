// Customer-scoping helpers (migration 060), mirroring orgScope.js one level down.
//
// Hierarchy: tenant > organisation > customer > site > block > building > floor.
//
//   super_admin / tenant_admin / org_admin → not customer-scoped; they may pass
//                                            ?customer_id=N to narrow a list.
//   customer_admin                         → hard-scoped to req.user.customer_id
//                                            (the JWT wins over any override).
//   approver / employee                    → not customer-scoped here (their
//                                            visibility is handled by org scope).
//
// Use scopeCustomerWhere() in SELECT WHERE clauses, effectiveCustomerId() for
// INSERTs, assertSiteCustomer() before mutating anything under a site.

const { query } = require('../db/pool');
const { intOrNull } = require('./tenantScope');

function isCustomerScoped(req) {
  return req.user && req.user.role === 'customer_admin';
}

/**
 * WHERE fragment that scopes a SELECT by customer.
 *   const cs = scopeCustomerWhere(req, 's.customer_id');
 *   sql += cs.sql; params.push(...cs.params);
 */
function scopeCustomerWhere(req, column = 'customer_id') {
  if (isCustomerScoped(req)) {
    const own = req.user.customer_id || null;
    // A customer_admin without a customer must see nothing, not everything.
    if (own === null) return { sql: ' AND 1 = 0', params: [] };
    return { sql: ' AND ' + column + ' = ?', params: [own] };
  }
  const cid = intOrNull(req.query.customer_id);
  if (cid === null) return { sql: '', params: [] };
  return { sql: ' AND ' + column + ' = ?', params: [cid] };
}

/** customer_id to store on an INSERT: forced for customer_admin, else the override. */
function effectiveCustomerId(req, overrideRaw) {
  if (isCustomerScoped(req)) return req.user.customer_id || null;
  return intOrNull(overrideRaw);
}

/**
 * For customer_admin: the site must belong to their customer. Everyone else
 * passes (their tenant/org checks happen elsewhere).
 *   const c = await assertSiteCustomer(req, siteId); if (!c.ok) return fail(res, c.msg, c.status);
 */
async function assertSiteCustomer(req, siteId) {
  if (!isCustomerScoped(req)) return { ok: true };
  const rows = await query('SELECT customer_id FROM `sites` WHERE id = ? LIMIT 1', [siteId]);
  if (rows.length === 0) return { ok: false, status: 404, msg: 'Site not found' };
  if (rows[0].customer_id !== req.user.customer_id) {
    return { ok: false, status: 403, msg: 'Forbidden: site belongs to a different customer' };
  }
  return { ok: true };
}

/**
 * Validate a customer id for a tenant (+ optionally an organisation).
 * Returns the row or null.
 */
async function loadCustomer(customerId, tenantId, organisationId) {
  if (customerId === null || customerId === undefined) return null;
  const rows = await query(
    'SELECT id, tenant_id, organisation_id FROM `customers` WHERE id = ? AND trash = 0 LIMIT 1',
    [customerId]
  );
  if (rows.length === 0) return null;
  const c = rows[0];
  if (tenantId !== null && tenantId !== undefined && c.tenant_id !== tenantId) return null;
  if (organisationId !== null && organisationId !== undefined && c.organisation_id !== organisationId) return null;
  return c;
}

module.exports = { isCustomerScoped, scopeCustomerWhere, effectiveCustomerId, assertSiteCustomer, loadCustomer };
