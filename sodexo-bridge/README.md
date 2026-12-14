# Sodexo Bridge

Standalone Node.js worker that syncs the **Sodexo (IFMS) MySQL** into the
Facility Management database — org hierarchy, employees, and pantry aggregates.
It is a sibling of `embassy-pantry-bridge`: the Sodexo source uses the **same
IFMS schema**, so the code is identical except for the source connection, the
provider tag (`source_system = 'sodexo'`), and the FM tenant it writes to.

Run both bridges side by side — Embassy on `:4000`, Sodexo on `:4001` — each
pointed at its own source DB and its own `FM_TENANT_ID`.

## What it does

Daily (self-arming at `SODEXO_SYNC_AT`), and on demand via HTTP:

```
0_org_pl          -> organisations   (source_system='sodexo', source_ref = pl_id)
0_org_pc          -> lookup only (block.pc_id -> pl_id -> organisation)
0_org_pc_block    -> sites           (source_ref = id)
0_org_pc_building -> buildings       (source_ref = id)
0_org_pc_floor    -> floors          (source_ref = id, floor_img -> layout_image_url)
1_user_master     -> users           (external_id = "sodexo:<id>")   [after orgs]
1_usr_pl_map      -> lookup only (user_id -> pl_id -> organisation)
60_pntry_order*   -> embassy_pantry_daily / _item_daily  (keyed by FM_TENANT_ID)
```

Idempotent: hierarchy rows are keyed on `(tenant_id, 'sodexo', source_ref)` (FM
migration 051); users on `users.external_id` (migration 054), namespaced
`sodexo:<id>` so they never collide with Embassy's bare ids. Re-running UPSERTs.

## Scope: multiple Sodexo orgs

Sodexo has **many** organisations (org_ids), not just one. By default the bridge
**discovers every org** in the Sodexo DB each run — `SELECT DISTINCT org_id FROM
0_org_pl WHERE trash = 0` — and syncs them all into the **one** FM tenant
(`FM_TENANT_ID`), each Sodexo `pl` becoming a separate FM organisation under it.
Because discovery runs per sync, orgs added in Sodexo are picked up
automatically — no restart, no config edit.

- Leave `SODEXO_ORG_ID` **empty** for discover-all (the normal setting).
- Set `SODEXO_ORG_ID=<n>` to **pin** a single org (testing / one-off re-sync).
- `GET /org/list` shows exactly which org_ids a run would process.

This is safe across orgs because every idempotency key is a **global** Sodexo
PK (`pl_id`, block/building/floor `id`, `user.id`) — not a per-org sequence —
so org 13's rows never collide with org 14's in the shared FM tenant. Confirm
once on a new source with `SELECT org_id, MIN(pl_id), MAX(pl_id) FROM 0_org_pl
GROUP BY org_id;` — if the `pl_id` ranges per org overlap, the keys are per-org
and `source_ref` would need `org_id` folded in.

**Re-sync semantics:** each run re-reads the full snapshot and UPSERTs —
existing rows are refreshed, new ones inserted, nothing duplicated. Rows that
**disappear** from Sodexo (trashed, mapping expired, org dropped) are left
frozen at their last state in FM, *not* deactivated. Add a "not-seen-this-run →
status 0" pass if you need decommissioning to propagate.

## Setup

```bash
cd sodexo-bridge
npm install
cp .env.example .env         # fill SODEXO_DB_*, FM_DB_*, BRIDGE_SECRET, FM_TENANT_ID
npm run dev                  # or: npm start
```

Boot log: `[sodexo-bridge] Sodexo pantry bridge up on :4001 (mode=live)` plus the
next scheduled sync time.

## Endpoints (all require `X-Bridge-Secret: <BRIDGE_SECRET>`, except `/health`)

| Method | Path | Purpose |
|---|---|---|
| GET  | `/health` | mode + uptime (open) |
| GET  | `/org/list` | the org_ids a run would process (pinned or discovered) — read-only |
| GET  | `/org/hierarchy?org_id=` | read one org's Sodexo hierarchy (read-only) |
| POST | `/org/import?tenant_id=[&org_id=][&dry_run=1][&only=hierarchy\|users]` | run the import. Default = ALL discovered orgs; `org_id=` targets one. Writes FM; `dry_run=1` rolls back |
| POST | `/pantry/sync?pc_id=&tenant_id=[&days=90][&dry_run=1]` | run the pantry aggregate sync |
| GET  | `/pantry/aggregated?scope_id=&from=&to=` | live pantry widget JSON |

Manual CLI runs (same work, no HTTP):
```bash
npm run preview:users     # dry, shows who WOULD sync
npm run pull:users        # hierarchy + users
npm run pull:pantry       # pantry aggregates
```

## FM-side wiring (no migration needed)

1. **Hierarchy + users** appear automatically as FM rows under `FM_TENANT_ID`.
2. **SSO** for Sodexo employees: register a `sodexo` SSO app in `backend/.env`
   (`SSO_APP_IDS=embassy,sodexo` + `SSO_SODEXO_*`). They match on **email**.
3. **Pantry dashboard**: add the Sodexo tenant to the FM backend's
   `EMBASSY_TENANT_MAP` (e.g. `10:7,11:9` — FM tenant 11 served by Sodexo pc_id
   9). The dashboard already reads `embassy_pantry_daily` for mapped tenants.

## Notes

- Set `FM_TENANT_ID` to Sodexo's **own** FM tenant — not the Embassy one.
- Employees are SSO-only (random non-login password); those without an email
  import as `status=0` (can't SSO without an email match key).
- `BRIDGE_MODE=mock` exercises the whole write path with canned data, for dev
  hosts that can't reach the Sodexo subnet.
- For prod Azure MySQL (TLS), drop `BaltimoreCyberTrustRoot.crt.pem` in this
  folder and set `SODEXO_DB_SSL=true`.
