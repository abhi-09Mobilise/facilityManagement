// Shared org-scope resolution for the Sodexo bridge.
//
// Decides which Sodexo org_ids a sync should process, used by the daily cron
// (server.js) and the CLI scripts (pull_users / preview_users) so they all
// agree on scope:
//   • SODEXO_ORG_ID set to a positive int -> that single org (targeted).
//   • otherwise                           -> discover EVERY org in the Sodexo
//     DB that has locations to import (0_org_pl).
// Resolved on each call, so orgs added in Sodexo are picked up automatically.

const orgHierarchy = require('./orgHierarchy');

function currentMode() {
  return String(process.env.BRIDGE_MODE || 'mock').toLowerCase() === 'live' ? 'live' : 'mock';
}

async function resolveOrgIds() {
  const pinned = parseInt(process.env.SODEXO_ORG_ID, 10);
  if (Number.isFinite(pinned) && pinned > 0) return [pinned];
  return currentMode() === 'mock' ? orgHierarchy.mockOrgIds() : await orgHierarchy.listOrgIds();
}

module.exports = { currentMode, resolveOrgIds };
