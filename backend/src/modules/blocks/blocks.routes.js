// /api/blocks — the level between Site and Building (migration 060).
const router = require('express').Router();
const ctrl = require('./blocks.controller');
const { authRequired, requireRole } = require('../../middleware/auth');

router.use(authRequired);

// Reads: any signed-in user (pickers on the booking side may need them).
router.get('/',        ctrl.list);
router.get('/:id',     ctrl.getOne);

// Writes: admins down to customer_admin (inside their own customer's sites).
router.post('/',       requireRole('super_admin', 'tenant_admin', 'org_admin', 'customer_admin'), ctrl.create);
router.put('/:id',     requireRole('super_admin', 'tenant_admin', 'org_admin', 'customer_admin'), ctrl.update);
router.delete('/:id',  requireRole('super_admin', 'tenant_admin'), ctrl.remove);

module.exports = router;
