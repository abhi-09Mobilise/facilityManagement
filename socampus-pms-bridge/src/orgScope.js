// Shared org-scope resolution for the Socampus -> PMS bridge.
//
// Decides which Socampus org_ids a sync should process, used by the daily cron
// (server.js) and the CLI scripts (pull_users / preview_users) so they all
// agree on scope:
//   • SOCAMPUS_ORG_ID set to a positive int -> that single org (targeted).
//   • otherwise -> discover EVERY organisation in the entitled Socampus tenant
//     (SOCAMPUS_TENANT_ID).
// Resolved on each call, so orgs added in Socampus are picked up automatically.

const socampusRead = require('./socampusRead');

function currentMode() {
  return String(process.env.BRIDGE_MODE || 'mock').toLowerCase() === 'live' ? 'live' : 'mock';
}

async function resolveOrgIds() {
  const pinned = parseInt(process.env.SOCAMPUS_ORG_ID, 10);
  if (Number.isFinite(pinned) && pinned > 0) return [pinned];
  return currentMode() === 'mock' ? socampusRead.mockOrgIds() : await socampusRead.listOrgIds();
}

module.exports = { currentMode, resolveOrgIds };
