// Pantry orders (FM -> Embassy). See pantryOrders.controller.js.
const router = require('express').Router();
const ctrl = require('./pantryOrders.controller');
const { authRequired, requireRole } = require('../../middleware/auth');

router.use(authRequired);

// Any logged-in user: where can I order, what is on the menu, my orders.
router.get('/locations',  ctrl.locations);
router.get('/booking',    ctrl.currentBooking);   // running booking -> preselect the room (061)
router.get('/menu',       ctrl.menu);
router.get('/mine',       ctrl.mine);
router.post('/',          ctrl.create);
router.post('/:id/retry', ctrl.retry);
router.get('/:id',        ctrl.getOne);

// Admins: every order in the tenant (feeds the dashboard later).
router.get('/', requireRole('super_admin', 'tenant_admin', 'org_admin', 'customer_admin'), ctrl.list);

module.exports = router;
