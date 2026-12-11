const router = require('express').Router();
const ctrl = require('./departments.controller');

const { authRequired, requireRole, tenantChecker } = require('../../middleware/auth');

router.use(authRequired);
router.use(requireRole('super_admin', 'tenant_admin', 'org_admin', 'customer_admin'));
router.use(tenantChecker);

router.get('/',      ctrl.list);
router.post('/',      ctrl.create);
router.put('/:id',    ctrl.update);
router.delete('/:id', requireRole('super_admin', 'tenant_admin'), ctrl.remove);

module.exports = router;
