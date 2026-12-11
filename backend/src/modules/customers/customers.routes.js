// /api/customers — the level between Organisation and Site (migration 060).
const router = require('express').Router();
const ctrl = require('./customers.controller');
const { authRequired, requireRole, tenantChecker } = require('../../middleware/auth');

router.use(authRequired);
router.use(tenantChecker);

// Reads: every admin level (customer_admin sees only their own customer).
router.get('/',       requireRole('super_admin', 'tenant_admin', 'org_admin', 'customer_admin'), ctrl.list);
router.get('/:id',    requireRole('super_admin', 'tenant_admin', 'org_admin', 'customer_admin'), ctrl.getOne);

// Writes: org_admin may create/update customers inside their org; customer_admin
// may update (name/logo) their own. Delete stays tenant-level.
router.post('/',      requireRole('super_admin', 'tenant_admin', 'org_admin'), ctrl.create);
router.put('/:id',    requireRole('super_admin', 'tenant_admin', 'org_admin', 'customer_admin'), ctrl.update);
router.delete('/:id', requireRole('super_admin', 'tenant_admin'), ctrl.remove);

module.exports = router;
