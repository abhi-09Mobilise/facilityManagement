// Inbound webhooks. See webhooks.controller.js for the contract.
//
// Auth: shared secret per route (no user session).
// Mount path: /api/webhooks

const express = require('express');
const ctrl = require('./webhooks.controller');

const router = express.Router();

// Embassy -> FM: pantry order status changed.
router.post('/embassy/pantry-order', ctrl.requireWebhookSecret, ctrl.embassyPantryOrder);

module.exports = router;
