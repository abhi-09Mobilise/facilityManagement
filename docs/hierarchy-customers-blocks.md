# Hierarchy: customers and blocks (migration 060)

Target hierarchy for every tenant, hand-made or synced:

```
tenant > organisation > customer > site > block > building > floor > facility
```

Two levels are new: **Customer** (between organisation and site) and
**Block** (between site and building), plus a **customer_admin** role.

## Why

Embassy's own structure (verified in its UI code, not guessed):

| FMS level | Embassy table | Embassy screen / label |
|---|---|---|
| organisation | `0_org` | Organisation |
| customer | `0_org_pl` | "Customer master" (`pl_name`, `cust_logo`) |
| site | `0_org_pc` | "Site" / "Profit Center" (`pc_desc`, `pc_ext_id`) |
| block | `0_org_pc_block` | Blocks |
| building | `0_org_pc_building` | – |
| floor | `0_org_pc_floor` | – |

Until now the sync put `0_org_pl` into `organisations` and `0_org_pc_block`
into `sites`, which is why "N1 Block" showed up as a site.

## What changed (step 1: schema + backend + role)

Additive only. No existing column, FK or unique key was changed; new columns
are NULLable so every current row and flow keeps working (Sodexo tenant 11
is untouched, its new columns stay NULL).

**Migration `060_customers_blocks.sql`** (applied on dev `fms_db`)

- `customers` (tenant, organisation, name, code, logo_url, status, trash, source_system/source_ref)
- `blocks` (tenant, site, name, code, status, trash, source_system/source_ref)
- `sites.customer_id`, `buildings.block_id`, `floors.block_id`, `users.customer_id` (all NULL, FK SET NULL)
- `users.role` and `role_permissions.role` enums gain `customer_admin`

**Backend**

| Area | Change |
|---|---|
| `modules/customers` | CRUD at `/api/customers` (list `?q=&organisation_id=&customer_id=`, site_count) |
| `modules/blocks` | CRUD at `/api/blocks` (list `?site_id=`, building_count) |
| `utils/customerScope.js` | `scopeCustomerWhere`, `effectiveCustomerId`, `assertSiteCustomer`, `loadCustomer` |
| sites | `customer_id` on list/create/update (validated against tenant + org), `?customer_id=` filter, customer scoping |
| buildings | `block_id` on list/create/update (must belong to the same site), `?block_id=`; changing a building's block moves its floors' `block_id` too |
| floors | `block_id` inherited from the building on create / building change, `?block_id=` |
| facilities | customer scoping on list; create/update guarded by site customer |
| users | `customer_id` on list/create/update/getOne; `customer_admin` may create/edit only `employee` / `approver` inside its customer |
| auth / SSO | JWT and `/auth/me` carry `customer_id` |
| permissions | `customer_admin` column in the matrix, defaults = org_admin's |
| role gates | `customer_admin` allowed where `org_admin` is (sites, blocks, buildings, floors, facilities create/update, departments, users, floor-scan, pantry-orders admin list); deletes stay tenant-level |

**Scoping rule:** `customer_admin` is hard-scoped to `users.customer_id`
(from the JWT); it sees and edits only sites/blocks/buildings/floors/facilities
under that customer and users with that `customer_id`. Admins above it may
narrow lists with `?customer_id=`.

**Frontend (step 1):** `Role` type, labels, chips and route/nav role lists
include `customer_admin`; permissions matrix shows the new column. Masters
pages for Customers and Blocks are step 2.

## Step 2: UI (done)

- Masters tabs: Organisations → **Customers** → Sites → **Blocks** → Buildings → Floors → Facilities
  (`pages/admin/masters/customers/*`, `pages/admin/masters/blocks/*`).
- Site form: Customer picker (filtered by organisation). Sites list: Customer column.
- Building form: Block picker (filtered by site; floors follow). Buildings and floors lists: Block column.
- User create/edit: Customer picker (shown when the organisation has customers).
- Masters cascade filter (`contexts/MastersFilterContext.tsx`): customer → site → block → building → floor.

## Step 3: bridge + one-time data conversion (done on dev)

Bridge (`embassy-pantry-bridge/src`):

| Embassy | FM | Note |
|---|---|---|
| `0_org` | `organisations` (one row, `source_ref` = org_id) | name = decrypted `org_name` if `EMBASSY_APP_KEY` is set, else the tenant name |
| `0_org_pl` | `customers` | |
| `0_org_pc` | `sites` (+ `customer_id`) | name = `pc_desc` (plain / decrypted) → active `0_org_pc_dsply_nme` → `Site <pc_ext_id>` |
| `0_org_pc_block` | `blocks` | |
| `0_org_pc_building` | `buildings` (+ `block_id`) | |
| `0_org_pc_floor` | `floors` (+ `block_id`) | |
| `1_user_master` + `1_usr_pl_map` | `users` (`organisation_id` = the org row, `customer_id` from pl) | |
| pantry rooms | `pantries` | site resolved via `pc_id` (fallback: the block's site) |

`laravelCrypt.js` decrypts Laravel `Crypt` values when `EMBASSY_APP_KEY` is set in the bridge `.env` (optional; Embassy team's call). Without it, 3 of the 4 dev sites use their display name or `Site <ext id>`.

The hierarchy sync refuses to run on a tenant still holding the pre-060 layout (sites = Embassy blocks, no embassy blocks, no org row). Convert once with:

```
node src/scripts/migrate_hierarchy_060.js          # dry run, prints the plan
node src/scripts/migrate_hierarchy_060.js --apply  # commit (one transaction)
node src/scripts/pull_hierarchy.js                 # then the normal syncs
node src/scripts/pull_users.js
node src/scripts/pull_pantry.js
```

What the conversion does: creates the org row, customers (from the legacy pl-based organisations), real sites (pc), blocks (from the legacy block-based sites); re-points buildings, floors, facilities, pantries, pantry_locations, pantry_orders, users, departments, occupancy_daily (same tenant only) to the new site/block/org/customer; soft-retires the legacy rows (`trash = 1`, `source_system` → `embassy_pl` / `embassy_block`). Nothing is deleted.

Done on dev tenant 10 on 2026-12-11: org "Embassy" → customers Embassy, Test, Wework, Dummy site → sites "Embassy Services Private Limited", "Mobilise app lab ltd", "Site 1002", "Site 1005" → blocks N1 Block, Test block, Dummy Block → 3 buildings → 4 floors; 4 pantries (3 newly synced because their site is now known).

## Still to do

1. Deploy to the dev server (backend `src`, frontend `dist`, bridge `src` incl. the new scripts) — the conversion is already done on the dev DB, so after deploy only the regular syncs run.
2. Optional: `EMBASSY_APP_KEY` in the bridge `.env` for real site / org / user names (Embassy team's OK needed).
3. `customer_admin` on dashboards (currently super/tenant admin only) if needed later.

## Testing

`scratchpad/hierarchy_e2e.js` (session scratchpad): temp backend on dev DB;
customers/sites/blocks/buildings/floors create + filters + delete guards,
customer_admin creation and scoping (sites, customers, blocks, buildings,
floors, users), forced customer on create, role matrix, and regression checks.
40/40 on 2026-12-11; all earlier suites re-run green afterwards.
