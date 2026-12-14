// Top-level router. Each module owns its own routes file + role guards.

const express = require('express');
const router = express.Router();

router.use('/auth', require('../modules/auth/auth.routes'));
// SSO — per-app (POST /api/sso/:app handshake + GET /api/sso/:app/land landing)
// SSO — per-app (POST /api/sso/:app handshake + GET /api/sso/:app/land landing)
router.use('/sso', require('../modules/auth/sso.routes'));

// Super-admin owned
router.use('/tenants', require('../modules/tenants/tenants.routes'));
router.use('/lookups', require('../modules/lookups/lookups.routes'));

// Tenant-admin owned (super_admin can target any tenant)
router.use('/organisations',      require('../modules/organisations/organisations.routes'));
router.use('/customers',          require('../modules/customers/customers.routes'));   // 060: org > customer > site
router.use('/blocks',             require('../modules/blocks/blocks.routes'));         // 060: site > block > building
router.use('/buildings',          require('../modules/buildings/buildings.routes'));
router.use('/users',              require('../modules/users/users.routes'));
router.use('/sites',              require('../modules/sites/sites.routes'));
router.use('/floors',             require('../modules/floors/floors.routes'));
router.use('/facilities',         require('../modules/facilities/facilities.routes'));
router.use('/departments',        require('../modules/departments/departments.routes'));
router.use('/meal-times',         require('../modules/mealTimes/mealTimes.routes'));
router.use('/pantries',           require('../modules/pantries/pantries.routes'));  // F06
router.use('/pantry-orders',      require('../modules/pantryOrders/pantryOrders.routes'));  // FM -> Embassy pantry orders

// Bookings (employee-driven) + approvals inbox
router.use('/bookings',  require('../modules/bookings/bookings.routes'));
router.use('/approvals', require('../modules/approvals/approvals.routes'));

// Facility feedback — users rate completed bookings from /my-bookings
router.use('/ratings',   require('../modules/ratings/ratings.routes'));

// Floor-plan auto-detection (admin only; proxies to Python microservice)
router.use('/floor-scan', require('../modules/floorScan/floorScan.routes'));

// Image uploads (admin only; proxies to Azure Blob sidecar)
router.use('/uploads', require('../modules/uploads/uploads.routes'));

// Cron-driven side jobs (gated by CRON_SECRET, no user auth)
router.use('/cron', require('../modules/cron/cron.routes'));

// Inbound webhooks from external systems (gated by a shared secret, no user auth)
router.use('/webhooks', require('../modules/webhooks/webhooks.routes'));

// Admin dashboards (super_admin + tenant_admin)
router.use('/dashboards', require('../modules/dashboards/dashboards.routes'));

// Configurable RBAC — roles & permissions matrix
router.use('/permissions', require('../modules/permissions/permissions.routes'));

router.get('/health', function (_req, res) {
  return res.json({ status: true, msg: 'ok' });
});

// Embassy SSO smoke-test endpoint. Any authenticated FMS JWT works — real
// FMS login OR a token exchanged via /auth/sso/embassy. Returns req.user
// so the Embassy team can confirm the handoff round-trip end-to-end.
const { authRequired } = require('../middleware/auth');
router.get('/demo', authRequired, function (req, res) {
  return res.json({
    status: true,
    msg: 'Embassy SSO round-trip successful. You are authenticated as this FMS user:',
    data: {
      authenticated_as: req.user,
      server_time: new Date().toISOString(),
    },
  });
});

module.exports = router;
