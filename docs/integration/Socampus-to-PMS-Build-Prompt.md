# Build Prompt — Consume Socampus/FMS data in PMS (data bridge + SSO)

> **How to use this file:** paste it to the AI agent working inside **PMS** (the
> application that needs Socampus data). It is a complete build brief.
>
> **Direction matters — read this first.** Socampus/FMS is the **SOURCE** (owns
> the data, read-only to you). PMS is the **DESTINATION** (you write into it).
> This is the *opposite* of the FMS integration prompt (where an app fed data
> *into* FMS). Here the data flows **Socampus ➜ PMS**.
>
> Replace the placeholders before (or while) building:
> - `<pms>` / `<slug>` — a short lowercase id for PMS, e.g. `pms`. Used as the
>   SSO route segment, the sync `source_system` tag, and the `source_ref` /
>   `external_id` namespace on the PMS side. Pick one and use it everywhere.
> - `https://pms.example.com` — the PMS origin (API + SPA).
> - `https://socampus.example.com` — the Socampus/FMS origin.
> - Anything in `<angle brackets>` is a value the Socampus/FMS admin gives you.

---

## 0. What you are building, and the prime directive

You are adding **two independent, additive capabilities** to **PMS**, so that
Socampus's org hierarchy + users flow **into PMS**, and (optionally) a Socampus
user can open PMS without a second login:

- **Part B — Data bridge:** a standalone worker that **reads the Socampus/FMS
  database** and **UPSERTs** org hierarchy + users into the **PMS** database, so
  Socampus's facilities and people exist inside PMS.
- **Part A — SSO:** let a user already signed into **Socampus** open **PMS**
  without a second login. (PMS is the *receiver* here — the mirror of what FMS
  does for Embassy/Sodexo.)

**Prime directive — do not disrupt PMS's core functionality:**

- The **bridge is a separate process** (own folder, own `package.json`, own
  port). It does **not** import or modify PMS's app code or routes.
- **Socampus-DB access is read-only** (a DB user with SELECT only). The bridge
  **never writes to Socampus** — it only reads Socampus and writes to **PMS**.
- The **SSO piece** is new, additive **receiver** routes on PMS. It does not
  change PMS's existing login, sessions, or user model — it mints a PMS session
  for an already-verified Socampus user and stops there.
- PMS schema changes are **additive only**: a couple of nullable columns + one
  unique index so synced rows can be keyed back to their Socampus source
  (B.4/B.5). No destructive migrations.

Treat Socampus as a fixed external system: you adapt to its read contract and
its SSO handshake contract. The only things you ask the Socampus team for are
listed in "What to request from the Socampus/FMS team" at the end.

---

# PART B — Data bridge (sync Socampus org + users INTO PMS)

A standalone Node service, modeled on Socampus's existing `sodexo-bridge` /
`embassy-pantry-bridge`, but pointed the other way. It **reads the Socampus/FMS
DB** and **UPSERTs** into the PMS DB: org hierarchy ➜ users. Daily self-arming
cron + manual HTTP triggers + CLI scripts.

## B.1 The one design idea that makes this portable

Keep two layers strictly separate:

- **Source read layer (Socampus)** — knows the Socampus/FMS schema. Produces a
  **normalized shape** (B.3). This part is **fixed** — the Socampus schema is
  documented in B.2 below, so you can copy these SELECTs almost verbatim.
- **Destination write layer (PMS)** — knows *your* PMS schema and your
  idempotency rules (B.4/B.5). **This is the part you write for PMS.** It takes
  the normalized shape and UPSERTs into whatever PMS tables hold orgs/sites/
  users.

The normalized shape (B.3) is the contract between them. If PMS ever changes its
schema, only the write layer changes; the Socampus reads don't.

## B.2 Socampus/FMS source schema (what you READ — read-only)

All in the Socampus DB (`fms_db`). Socampus is **multi-tenant**; you sync one
tenant (or a set) identified by `tenant_id`. Ask the Socampus admin which
`tenant_id`(s) belong to the org(s) PMS should receive.

| Table | Columns you read |
|---|---|
| `tenants` | `id`, `name`, `status` |
| `organisations` | `id`, `tenant_id`, `name`, `slug`, `logo_url`, `status` |
| `sites` | `id`, `tenant_id`, `organisation_id`, `name`, `status` |
| `buildings` | `id`, `tenant_id`, `organisation_id`, `site_id`, `name`, `status` |
| `floors` | `id`, `tenant_id`, `site_id`, `building_id`, `name`, `layout_image_url`, `status` |
| `users` | `id`, `external_id`, `tenant_id`, `organisation_id`, `department_id`, `username`, `name`, `lname`, `email`, `mobile`, `designation`, `role`, `status`, `is_approved`, `trash` |

Read rules:
- Always filter `trash = 0` on `users` (soft-deleted rows).
- Scope every query by `tenant_id = ?` (the Socampus tenant PMS is entitled to).
- Treat the Socampus `id` of each row as its **source primary key** — this is
  what PMS keys its own rows against (B.4/B.5).

> Note: Socampus's own `users.external_id` may already be namespaced from *its*
> upstream (e.g. `sodexo:123`). To PMS that's just an opaque attribute — PMS
> keys on the Socampus **`users.id`**, not on Socampus's `external_id`.

## B.3 Normalized shape (contract between read and write layers)

`socampusRead.listOrgIds(tenantId)` → `number[]` (every Socampus
`organisations.id` in that tenant to sync — discover them, B.7).

`socampusRead.fetchHierarchy(tenantId, orgId)` →
```jsonc
{
  "organisations": [{ "src_id": 101, "name": "...", "logo": null, "status": 1 }],
  "sites":         [{ "src_id": 301, "org_src_id": 101, "name": "...", "status": 1 }],
  "buildings":     [{ "src_id": 401, "site_src_id": 301, "name": "...", "status": 1 }],
  "floors":        [{ "src_id": 501, "site_src_id": 301, "building_src_id": 401,
                      "name": "...", "layout_image_url": null, "status": 1 }]
}
```

`socampusRead.fetchUsers(tenantId, orgId)` →
```jsonc
[{ "src_id": 9001, "email": "a@x.com", "name": "Asha", "lname": "Rao",
   "mobile": "900...", "designation": "Manager", "status": 1,
   "is_approved": 1, "org_src_id": 101 }]
```
Rules: `src_id` = the **Socampus primary key** (`organisations.id`, `sites.id`,
…, `users.id`). `email` lowercased/trimmed or null. Only include users who
should have PMS access (active, in-scope).

## B.4 PMS write layer — hierarchy (idempotent)

Write the normalized hierarchy into whatever PMS tables represent
organisations / sites / buildings / floors (name them to match PMS). The key
requirement is **idempotency**: each PMS row must be traceable to its Socampus
source so re-runs UPDATE instead of duplicating.

**Add two nullable columns + a unique index to each of those PMS tables**
(additive migration, PMS-owned):
```sql
ALTER TABLE <pms_org_table> ADD COLUMN source_system VARCHAR(20) NULL;
ALTER TABLE <pms_org_table> ADD COLUMN source_ref    BIGINT      NULL;
CREATE UNIQUE INDEX ux_<pms_org_table>_src
  ON <pms_org_table> (source_system, source_ref);
-- repeat for sites / buildings / floors tables
```

For each item: `SELECT id ... WHERE source_system='<slug>' AND source_ref=?`
(the Socampus `src_id`). If found → UPDATE; else → INSERT. Use
`source_system = 'socampus'` (or `'<slug>'` — pick one convention and keep it)
so these rows are clearly tagged as Socampus-origin and coexist with PMS's own
native rows. Resolve parents via maps you build during the run
(src_id → freshly-upserted PMS id). Run inside a transaction; `dry_run` rolls back.

## B.5 PMS write layer — users (idempotent)

Write into the PMS `users` (or equivalent) table, keyed by a **namespaced source
reference** so Socampus users never collide with PMS's native users or with
another source's users.

Add to the PMS users table (additive):
```sql
ALTER TABLE <pms_users> ADD COLUMN external_ref VARCHAR(128) NULL;
CREATE UNIQUE INDEX ux_<pms_users>_external_ref ON <pms_users> (external_ref);
```
- `external_ref = 'socampus:' + src_id` (e.g. `socampus:9001`). **Namespace it** —
  the index is global, so a bare Socampus id could collide with a PMS-native id.
- `SELECT id FROM <pms_users> WHERE external_ref = 'socampus:<src_id>'` → UPDATE
  else INSERT.
- Map Socampus fields onto PMS columns: `name`, `lname`, `email`, `mobile`,
  `designation`, and resolve the PMS organisation id from `org_src_id` against
  the orgs your hierarchy run just wrote.
- `password`: a **non-loginable** random string (e.g. `'!socampus-sso-' + rand`,
  not a valid bcrypt hash) so local password login always fails — these are
  SSO-only accounts provisioned from Socampus.
- If `email` is null → import with PMS's "cannot sign in" status (the SSO match
  in Part A is by email, so an emailless user can't SSO anyway).

## B.6 Behavior: scope, cron, re-sync

- **Scope:** `resolveOrgIds()` — if `SOCAMPUS_ORG_ID` is set to one Socampus org
  id → `[that]` (targeted); else **discover all** orgs in the entitled tenant
  (`SELECT id FROM organisations WHERE tenant_id = ? AND status = 1`) and loop
  them, all into PMS. Resolve the list fresh each run so new Socampus orgs are
  picked up without a restart.
- **Tenant entitlement:** always bounded by the `SOCAMPUS_TENANT_ID` the Socampus
  admin gave you. Never read other tenants' data.
- **Cron:** a self-arming daily timer at `SYNC_AT` (HH:MM). Each run: discover
  orgs → hierarchy for **all** orgs → users for **all** orgs. Gated behind
  `SYNC_ENABLED=true`.
- **Re-sync semantics:** each run re-reads the **full snapshot** from Socampus
  and UPSERTs — existing PMS rows refreshed, new ones inserted, **nothing
  duplicated**. ⚠️ Rows that **disappear** from Socampus (deleted / out of scope)
  are **left frozen** in PMS, not deactivated. If you need decommissioning to
  propagate, add a "not-seen-this-run → set PMS status inactive" pass.

## B.7 Architecture / files
```
socampus-pms-bridge/
├── package.json            # name "socampus-pms-bridge", standalone
├── .env.example            # see B.8
├── src/
│   ├── socampusDb.js       # SOURCE: Socampus/FMS DB pool (read-only)
│   ├── pmsDb.js            # DESTINATION: PMS DB pool (write)
│   ├── socampusRead.js     # read layer -> normalized shape (B.3) + listOrgIds()
│   ├── importHierarchy.js  # UPSERT orgs/sites/buildings/floors into PMS (B.4)
│   ├── importUsers.js      # UPSERT users into PMS (B.5)
│   ├── orgScope.js         # resolveOrgIds(): pinned SOCAMPUS_ORG_ID else discover all
│   ├── server.js           # express: health + triggers + daily cron (B.9)
│   └── mock.js             # canned normalized data for BRIDGE_MODE=mock
└── scripts/
    ├── preview_users.js    # dry-run: who WOULD sync (read-only)
    └── pull_users.js       # apply hierarchy + users
```

## B.8 ENV — bridge
```ini
# --- service ---
PORT=4003                         # pick a free port (embassy=4000, sodexo=4001, floor-scan=5001)
CORS_ORIGIN=*                     # lock to the PMS backend host in prod
BRIDGE_SECRET=<random-hex>        # X-Bridge-Secret required on every route except /health
BRIDGE_MODE=live                  # 'mock' = canned data, no DB touched

# --- SOURCE: Socampus/FMS DB (READ-ONLY) ---
SOCAMPUS_DB_HOST=...
SOCAMPUS_DB_PORT=3306
SOCAMPUS_DB_USER=<read-only user>
SOCAMPUS_DB_PASSWORD=...
SOCAMPUS_DB_NAME=fms_db
SOCAMPUS_DB_SSL=false
SOCAMPUS_DB_TIMEOUT_MS=8000

# --- sync scope ---
SYNC_ENABLED=true
SYNC_AT=03:00
SOCAMPUS_TENANT_ID=<the Socampus tenant PMS is entitled to>   # REQUIRED
SOCAMPUS_ORG_ID=                  # EMPTY = discover & sync ALL orgs in that tenant; set one to pin

# --- DESTINATION: PMS DB (WRITE target) ---
PMS_DB_HOST=...
PMS_DB_PORT=3306
PMS_DB_USER=<pms write user>
PMS_DB_PASSWORD=...
PMS_DB_NAME=pms_db
PMS_DB_CONNECTION_LIMIT=4
PMS_DB_TIMEOUT_MS=8000
```
Generate `BRIDGE_SECRET`: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.

## B.9 HTTP endpoints (all require `X-Bridge-Secret`, except `/health`)
- `GET  /health` — mode + uptime (open).
- `GET  /org/list` — the Socampus org_ids a run would process (read-only; verify scope).
- `POST /org/import?[org_id=][&dry_run=1][&only=hierarchy|users]` —
  default = all discovered orgs in the entitled tenant; `org_id=` targets one;
  `dry_run=1` rolls back.
- CLI: `npm run preview:users` (dry), `pull:users`.

## B.10 Safety checks before go-live
1. **Socampus DB user is read-only.** The bridge must be incapable of writing to
   `fms_db`.
2. **Tenant isolation:** every Socampus read is filtered by `SOCAMPUS_TENANT_ID`.
   PMS never pulls another tenant's data.
3. `BRIDGE_SECRET` set; `.env` git-ignored; no real secrets committed.
4. PMS idempotency columns + unique indexes exist (B.4/B.5) **before** the first
   real import, or re-runs will duplicate.
5. `GET /org/list` then `preview:users` show the right scope before any write.

---

# PART A — SSO (a Socampus user opens PMS)

Direction mirror of FMS's SSO: here **Socampus mints**, **PMS validates**. PMS is
the *receiver* (the role FMS plays for Embassy/Sodexo). Skip this whole part if
PMS doesn't need cross-login.

## A.1 The model (three tokens)

| Token | Made by | Signed with | Lifetime | Seen by |
|---|---|---|---|---|
| **Handshake JWT** | **Socampus** | shared secret agreed with PMS | ≤ 5 min | Socampus server → PMS server |
| **st_token** (one-time code) | **PMS** | PMS's own secret (opaque to Socampus) | ~120 s, single-use, app-bound | passed through the browser |
| **PMS session token** | **PMS** | PMS's own secret | your normal session TTL | PMS frontend |

Flow:
1. **Handshake** — Socampus's backend POSTs a Handshake JWT (in `Authorization`)
   to PMS. PMS verifies it, finds the matching PMS user (by email — the user the
   bridge synced), returns an `st_token` + a `redirect_url`.
2. **Validate** — the `st_token` is exchanged for a real **PMS session token**.
   PMS's SPA stores it and the user is signed in.

**Hard prerequisite:** the Socampus user must **already exist in PMS** — which is
exactly what Part B's bridge guarantees (it syncs Socampus users into PMS with
their email). SSO authenticates; it never auto-creates accounts.

## A.2 What PMS builds (the receiver side)

Copy the shape of FMS's `sso.controller` / `embassySso` middleware:

- **`POST /api/sso/socampus`** — verify the handshake JWT in the `Authorization:
  Bearer` header (HS256, shared secret, enforce `iss`, `aud`, max age ≤ 5 min,
  ±60 s clock skew, require an `email` claim). Resolve the email to a PMS user.
  Mint a single-use, ~120 s, app-bound `st_token` (signed with PMS's own secret).
  Return `{ st_token, redirect_url: 'https://pms.example.com/sso/socampus' }`.
- **`POST /api/sso/socampus/validate`** — verify the `st_token` (signature,
  not-expired, not-already-used, app matches), load the PMS user, mint a normal
  PMS session token, return `{ token, user }`.
- **(optional) `GET /api/sso/socampus/land?token=`** — the cookie variant: set an
  HttpOnly session cookie and 302 into the PMS UI.
- A frontend route `/sso/socampus` that reads `?token=`, POSTs it to `/validate`,
  stores the PMS token, and lands the user in PMS.

Rate-limit these (e.g. 60/min/IP). None require an existing PMS session — these
*are* the sign-in. Resolve the user by **email** (what the bridge wrote); fall
back to `external_ref = 'socampus:<id>'` if you prefer id-matching (then
Socampus must put that exact value in the handshake identity claim).

## A.3 What Socampus builds (the minter side — a request to the Socampus team)

Socampus/FMS currently only *receives* SSO; to be the *source* for PMS it needs a
small **additive** server-side route that, for a signed-in Socampus user, mints a
Handshake JWT and redirects to PMS:
```js
// Socampus backend (new, additive — does not touch existing SSO receiver)
const jwt = require('jsonwebtoken');
const handshakeJwt = jwt.sign(
  { email: user.email },
  process.env.PMS_SSO_SHARED_SECRET,
  { algorithm: 'HS256', issuer: 'socampus', audience: 'pms', expiresIn: 120 },
);
// POST it to https://pms.example.com/api/sso/socampus, then redirect the browser
// to https://pms.example.com/sso/socampus?token=<st_token>
```

## A.4 ENV — SSO

**PMS env** (the receiver):
```ini
SSO_APP_IDS=socampus                          # PMS's registry of who may sign in
SSO_SOCAMPUS_ALG=HS256
SSO_SOCAMPUS_SECRET=<same string Socampus stores as PMS_SSO_SHARED_SECRET>
SSO_SOCAMPUS_ISSUER=socampus
SSO_SOCAMPUS_AUDIENCE=pms
SSO_SOCAMPUS_IDENTITY=email
SSO_SOCAMPUS_RESOLVE_BY=email                  # email -> pms users.email
SSO_SOCAMPUS_POST_LOGIN=/dashboard
```

**Socampus env** (the minter — ask the Socampus admin to add):
```ini
PMS_SSO_BASE_URL=https://pms.example.com       # where /api/sso/socampus lives
PMS_SSO_SHARED_SECRET=<same string as PMS's SSO_SOCAMPUS_SECRET>
PMS_SSO_ISSUER=socampus
PMS_SSO_AUDIENCE=pms
```
The secret is agreed out-of-band and identical on both sides.

## A.5 SSO security (non-negotiable)
- Mint server-side only; the shared secret never reaches a browser.
- Handshake `exp` ~120 s; reject >5 min by `iat`; keep clocks ±60 s.
- Shared secret: high-entropy, in a secrets manager, never committed, rotated in
  lockstep with Socampus.
- st_token: single-use, ~120 s — exchange promptly, never log/cache/retry it.
- HTTPS only.

---

## What to request from the Socampus/FMS team
1. The Socampus origin URL (`https://socampus.example.com`) and the Socampus DB
   host.
2. **Read-only** DB credentials for `fms_db`, and network access from the bridge
   host to Socampus MySQL.
3. The **`tenant_id`** (and org ids, if scoped) PMS is entitled to sync.
4. (If SSO) the shared secret, and confirmation that Socampus will add the
   **minter route + `PMS_SSO_*` env** (§A.3/A.4) — this is a small additive
   change on their side; their existing SSO receiver is untouched.
5. Confirmation of the Socampus schema/column names in B.2 for the target
   version (they should match, but verify `logo_url` / `layout_image_url` /
   `is_approved` exist).

## Acceptance checklist
- [ ] Bridge is a separate process; Socampus DB touched **read-only**; PMS app
      core untouched; PMS migrations are additive only.
- [ ] `GET /org/list` returns the entitled tenant's Socampus orgs;
      `preview:users` shows the plan.
- [ ] A dry-run import, then a real import, populate PMS with
      `source_system='socampus'` and `external_ref='socampus:…'`.
- [ ] Re-running the sync updates in place (no duplicates).
- [ ] (If SSO) a Socampus user with a matching email, synced by the bridge, can
      go handshake → st_token → validate and land signed-in in PMS.
