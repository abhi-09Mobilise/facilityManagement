# socampus-pms-bridge

Reads the **Socampus/FMS** database (`fms_db`, read-only) and syncs its org
hierarchy + users into the **PMS** database. It is the mirror of
[`sodexo-bridge`](../sodexo-bridge), pointed the other way:

```
sodexo-bridge:  SODEXO (IFMS)  ──read──▶  FMS fms_db   (write)
this bridge:    Socampus fms_db ──read──▶  PMS pms_db   (write)
```

Because **PMS uses the same schema as FMS** (`organisations`, `sites`,
`buildings`, `floors`, `users` with `source_system` + `source_ref` +
`external_id`), the write layer is the same SQL as the FMS write layer — only
the source read layer differs (it reads Socampus's own FMS-schema tables, so the
mapping is 1:1, no IFMS-style transform).

## What it does

- **Hierarchy:** Socampus `organisations/sites/buildings/floors` (scoped to one
  Socampus tenant) ➜ the same PMS tables, keyed by
  `(tenant_id, source_system='socampus', source_ref=<Socampus id>)`. Idempotent
  UPSERT.
- **Users:** Socampus `users` ➜ PMS `users`, keyed by
  `external_id = 'socampus:<Socampus user id>'` (globally unique). SSO-only
  accounts (unusable local password). A user with no email imports inactive.
- **Multi-org:** discovers every organisation in the entitled Socampus tenant
  each run (or pin one via `SOCAMPUS_ORG_ID`) and loops them into the one PMS
  tenant (`PMS_TENANT_ID`).
- **Daily cron:** self-arming at `SYNC_AT`, gated by `SYNC_ENABLED=true`.
- **Re-sync:** each run re-reads the full snapshot and UPSERTs — existing rows
  refreshed, new ones inserted, nothing duplicated. ⚠️ Rows that disappear from
  Socampus are left frozen in PMS, not deactivated.

## Setup

```bash
cd socampus-pms-bridge
cp .env.example .env     # fill in SOCAMPUS_DB_*, SOCAMPUS_TENANT_ID, PMS_DB_*, PMS_TENANT_ID, BRIDGE_SECRET
npm install
npm start                # or: pm2 start src/server.js --name socampus-pms-bridge
```

Prerequisites on the PMS DB: the FMS-style idempotency columns must exist —
`source_system`/`source_ref` on `organisations/sites/buildings/floors`
(migration 051 equivalent) and a unique `external_id` on `users` (054).

## HTTP endpoints (all require `X-Bridge-Secret`, except `/health`)

| Method | Path | Purpose |
|---|---|---|
| GET  | `/health` | mode + uptime (open) |
| GET  | `/org/list` | the Socampus org_ids a run would process (read-only; verify scope) |
| GET  | `/org/hierarchy?org_id=` | one org's normalized tree (read-only) |
| POST | `/org/import?[org_id=][&dry_run=1][&only=hierarchy\|users]` | WRITE: upsert into PMS. Default = all discovered orgs; `org_id=` targets one; `dry_run=1` rolls back |

```bash
# discover scope
curl -s localhost:4003/org/list -H "X-Bridge-Secret: $BRIDGE_SECRET"
# dry-run the full import
curl -s -X POST "localhost:4003/org/import?dry_run=1" -H "X-Bridge-Secret: $BRIDGE_SECRET"
# apply it
curl -s -X POST "localhost:4003/org/import" -H "X-Bridge-Secret: $BRIDGE_SECRET"
```

## CLI

```bash
npm run preview:users    # read-only: who WOULD sync (+ --json)
npm run pull:users       # apply users (needs hierarchy synced first); --dry to roll back
```

## Safety checks before go-live

1. `SOCAMPUS_DB_USER` is **read-only** — the bridge can never write to `fms_db`.
2. Every Socampus read is bounded by `SOCAMPUS_TENANT_ID`; PMS never pulls
   another tenant's data.
3. `PMS_TENANT_ID` is the PMS tenant that should own the Socampus data.
4. `BRIDGE_SECRET` set; `.env` git-ignored; no real secrets committed.
5. `GET /org/list` then `npm run preview:users` show the right scope before any
   write; then `POST /org/import?dry_run=1`, then the real import.

> **Scope note:** this bridge syncs **org hierarchy + users** (the core of what
> `sodexo-bridge` does). Pantry aggregation was intentionally left out — it is
> IFMS-source-specific and not part of the Socampus→PMS data set. If PMS needs
> it, it can be added the same way `sodexo-bridge/src/syncPantry.js` does.
