# Build Prompt — Integrate an application with Socampus/FMS (SSO + data bridge)

> **How to use this file:** paste it to the AI agent working inside the
> application you want to integrate. It is a complete build brief. Replace the
> placeholders before (or while) building:
> - `<app>` / `<slug>` — a short lowercase id for your app, e.g. `acme`. Used as
>   the SSO route segment, the sync `source_system` tag, and the `external_id`
>   namespace. Pick one and use it everywhere.
> - `https://fms.example.com` — the Socampus/FMS origin (API + SPA, same origin).
> - Anything in `<angle brackets>` is a value the FMS/Socampus admin gives you.

---

## 0. What you are building, and the prime directive

You are adding **two independent, additive capabilities** to an existing
application, so its users and data flow into **Socampus/FMS** (the Facility
Management System):

- **Part A — SSO:** let a user already signed into your app open FMS without a
  second login.
- **Part B — Data bridge:** a standalone worker that syncs your org hierarchy +
  users (and optionally pantry data) into the FMS database, so those users exist
  in FMS for SSO to match, and FMS dashboards show your sites.

**Prime directive — do not disrupt the host app's core functionality:**

- The **bridge is a separate process** (its own folder, own `package.json`, own
  port). It does **not** import or modify the host app's code, routes, or schema.
- Source-DB access is **read-only** (a DB user with SELECT only, or only SELECT
  statements). The bridge **never writes to the source DB** — it only reads it
  and writes to the **FMS** DB.
- The **SSO piece** is one new **server-side** function/route that mints a token.
  It does not change the host app's existing login, sessions, or user model.
- No changes to the host app's database schema. No new dependencies forced on the
  host app beyond a JWT library it likely already has.

Treat FMS as a fixed external system: you adapt to its contracts (below); you do
not ask FMS to change for you beyond the env registration in §A.4 and §B.9.

---

# PART A — SSO integration

## A.1 The model

A miniature OAuth authorization-code handshake with three tokens:

| Token | Made by | Signed with | Lifetime | Seen by |
|---|---|---|---|---|
| **Handshake JWT** (assertion) | **your app** | shared secret agreed with FMS | ≤ 5 min | your server → FMS server |
| **st_token** (one-time code) | FMS | FMS's own secret (opaque to you) | 120 s, single-use, app-bound | passed through the browser |
| **FMS JWT** (session) | FMS | FMS's own secret (opaque to you) | ~12 h | your frontend, as `Bearer` on FMS APIs |

Flow (the 2-call path):
1. **Handshake** — your **backend** POSTs a Handshake JWT (in the `Authorization`
   header) to FMS. FMS verifies it, finds the matching FMS user, returns an
   `st_token` + a `redirect_url`.
2. **Validate** — the `st_token` is exchanged for a real **FMS JWT** + user. Your
   frontend stores the FMS JWT and uses it as `Authorization: Bearer <jwt>` on
   FMS API calls.

Your shared secret only ever signs the handshake, server-side. FMS's own signing
secret never leaves FMS. The st_token is single-use + short-lived so it can
safely travel through the browser between the two calls.

**Hard prerequisite:** the user must **already exist in FMS** (created by Part B's
sync or by an FMS admin). SSO authenticates; it never auto-creates accounts. The
identity in your Handshake JWT must match an existing FMS user — by **email** by
default (see A.4).

## A.2 What to build in your app

1. **Server-side**, when your signed-in user chooses "Open FMS": mint a Handshake
   JWT (A.3) and `POST` it to `https://fms.example.com/api/sso/<slug>`.
   - Mint it on the **server only**. Never in the browser — that leaks the secret.
2. Take the returned `st_token` and either:
   - **(recommended)** redirect the browser to
     `https://fms.example.com/sso/<slug>?token=<st_token>` — FMS's own SPA
     exchanges it and lands the user in FMS; **or**
   - call `POST /api/sso/<slug>/validate` yourself to get the FMS JWT and drive
     FMS's APIs from your own frontend.

> `redirect_url` returned by the handshake is bare (`…/sso/<slug>`, no token).
> If you use the redirect path, **append `?token=<st_token>` yourself**.

## A.3 The Handshake JWT you mint

- **Alg:** `HS256` (shared secret) — default. `RS256` also supported (you sign
  with your private key, give FMS your public key).
- **Claims:**

| Claim | Required | Value |
|---|---|---|
| `email` | ✅ (default identity claim) | the user's email; must equal an FMS user's email (case-insensitive) |
| `iss` | ✅ | the issuer FMS registered for you (defaults to `<slug>`) |
| `aud` | ✅ | `fms` |
| `iat` | ✅ (auto) | FMS rejects tokens older than **5 min** by `iat` |
| `exp` | ✅ (auto) | keep short, e.g. 120 s |
| `sub` | optional | your internal user id |
| `jti` | optional | unique id (hygiene) |

`iss` and `aud` are **verified** — must match FMS's registration or it fails.

```js
// your backend
const jwt = require('jsonwebtoken');
const handshakeJwt = jwt.sign(
  { email: user.email },
  process.env.FMS_SSO_SHARED_SECRET,
  { algorithm: 'HS256', issuer: '<slug>', audience: 'fms', expiresIn: 120 },
);
```

## A.4 ENV — SSO

**Your app's env** (the side that mints):
```ini
FMS_SSO_BASE_URL=https://fms.example.com     # where /api/sso/<slug> lives
FMS_SSO_SLUG=<slug>
FMS_SSO_SHARED_SECRET=<same string FMS stores as SSO_<SLUG>_SECRET>
FMS_SSO_ISSUER=<slug>                          # must equal FMS's SSO_<SLUG>_ISSUER
FMS_SSO_AUDIENCE=fms                           # must equal FMS's SSO_<SLUG>_AUDIENCE
```

**FMS backend env** (ask the FMS admin to add this — no FMS code change):
```ini
SSO_APP_IDS=embassy,<slug>                     # append your slug, keep the rest
SSO_<SLUG>_ALG=HS256
SSO_<SLUG>_SECRET=<same string as your FMS_SSO_SHARED_SECRET>
SSO_<SLUG>_ISSUER=<slug>
SSO_<SLUG>_AUDIENCE=fms
SSO_<SLUG>_IDENTITY=email                       # which JWT claim carries identity
SSO_<SLUG>_RESOLVE_BY=email                     # email -> users.email; external_id -> users.external_id
SSO_<SLUG>_POST_LOGIN=/overview
SSO_<SLUG>_ENABLED=true
```
Only `SSO_APP_IDS` (append your slug) and `SSO_<SLUG>_SECRET` are strictly
required; the rest default to the values shown. The secret is agreed out-of-band
and identical on both sides.

**Match by email vs external_id:** prefer **email** (simplest — JWT `email`
matched against `users.email`). Use `external_id` only if emails differ between
systems; then your JWT identity claim must equal the FMS `users.external_id` your
bridge wrote, which is **namespaced** `<slug>:<yourUserId>` (see B.5).

## A.5 FMS SSO endpoints (fixed contract)

Base `https://fms.example.com/api/sso`. Rate-limited 60 req/min/IP. No existing
FMS session required — these *are* the sign-in.

**`POST /api/sso/<slug>`** — handshake (server-to-server)
```
Authorization: Bearer <Handshake JWT>
```
→ `200 { status:true, data:{ st_token, redirect_url } }`
→ `404 {msg:"Unknown SSO application"}` (slug not registered/enabled)
→ `401 {msg:"Unauthorized"}` (bad token / wrong iss/aud / >5min / user not
   provisioned / inactive — deliberately generic)

**`POST /api/sso/<slug>/validate`** — exchange st_token → FMS JWT
```
Content-Type: application/json
{ "token": "<st_token>" }
```
→ `200 { status:true, data:{ token:<FMS JWT>, user:{id,username,name,lname,email,role,tenant_id,tenant_name,organisation_id,organisation_name,department_id} } }`
→ `401` invalid/expired/already-used/app-mismatch st_token
→ `403 {msg:"Account is unavailable"}`

**`GET /api/sso/<slug>/land?token=<st_token>`** — alternative: sets an HttpOnly
cookie (`fm_session`) and 302s into FMS's UI (`/overview`). Use this **or**
validate, not both.

## A.6 SSO security (non-negotiable)
- Mint server-side only; secret never in the browser.
- Handshake `exp` ~120 s; FMS rejects >5 min by `iat`; keep clocks ±60 s.
- Shared secret: high-entropy, in a secrets manager, never committed, rotated
  with FMS in lockstep.
- st_token: single-use, 120 s — exchange promptly, never log/cache/retry it.
- HTTPS only.

---

# PART B — Data bridge (sync your org + users into FMS)

A standalone Node service, modeled on FMS's existing `embassy-pantry-bridge` /
`sodexo-bridge`. It **reads your source DB** and **UPSERTs** into the FMS DB:
org hierarchy → users → (optional) pantry. Daily self-arming cron + manual HTTP
triggers + CLI scripts.

## B.1 The one design idea that makes this portable

Keep two layers strictly separate:

- **Source read layer** — knows *your* database. Produces a **normalized shape**
  (B.3). This is the only part you write from scratch for your schema.
- **FMS write layer** — knows the FMS schema and idempotency rules (B.4/B.5).
  This is essentially identical across all integrations; copy it from the Sodexo
  bridge.

If your app happens to use the **IFMS** schema (tables `0_org_pl`,
`0_org_pc_block`, `0_org_pc_building`, `0_org_pc_floor`, `1_user_master`,
`1_usr_pl_map`, `60_pntry_*`), you can reuse the existing read queries verbatim.
Otherwise, write SELECTs against your own tables that **return the normalized
shape below** — the write layer won't change.

## B.2 Architecture / files
```
<app>-bridge/
├── package.json            # name "<app>-bridge", standalone
├── .env.example            # see B.8
├── src/
│   ├── db.js               # SOURCE DB pool (read-only)
│   ├── fmDb.js             # FM DB pool (write)
│   ├── orgRead.js          # SOURCE read layer -> normalized shape (B.3) + listOrgIds()
│   ├── importHierarchy.js  # UPSERT organisations/sites/buildings/floors (B.4)
│   ├── importUsers.js      # UPSERT users (B.5)
│   ├── orgScope.js         # resolveOrgIds(): pinned <APP>_ORG_ID else discover all
│   ├── syncPantry.js       # optional pantry aggregates (B.6)
│   ├── server.js           # express: health + triggers + daily cron (B.7)
│   └── mock.js             # canned normalized data for BRIDGE_MODE=mock
└── scripts/
    ├── preview_users.js    # dry-run: who WOULD sync (read-only)
    ├── pull_users.js       # apply hierarchy? + users
    └── pull_pantry.js      # apply pantry
```

## B.3 Normalized shape (contract between read and write layers)

`orgRead.listOrgIds()` → `number[]` (every org id to sync — discover them, B.7).

`orgRead.fetchHierarchy(orgId)` →
```jsonc
{
  "organisations": [{ "src_id": 101, "name": "...", "logo": null, "status": 1 }],
  "sites":         [{ "src_id": 301, "org_src_id": 101, "name": "...", "status": 1 }],
  "buildings":     [{ "src_id": 401, "site_src_id": 301, "name": "...", "status": 1 }],
  "floors":        [{ "src_id": 501, "site_src_id": 301, "building_src_id": 401,
                      "name": "...", "layout_image_url": null, "status": 1 }]
}
```

`orgRead.fetchUsers(orgId)` →
```jsonc
[{ "src_id": 9001, "email": "a@x.com", "name": "Asha", "lname": "Rao",
   "mobile": "900...", "designation": "Manager", "status": 1,
   "is_approved": 1, "org_src_id": 101 }]
```
Rules: `src_id` = the **source primary key** (used as the FMS idempotency key —
see B.5 caveat). `email` lowercased/trimmed or null. A user with **no email**
imports as `status=0` (can't SSO without an email match). Only include users who
should have FMS access (active, in-scope).

## B.4 FMS write layer — hierarchy (idempotent)

FMS tables (fixed): `organisations`, `sites`, `buildings`, `floors`. Each row is
keyed to its source by **`(tenant_id, source_system, source_ref)`** (FMS already
has this — migration 051; `source_system` is VARCHAR, `source_ref` BIGINT).

For each item: `SELECT id ... WHERE tenant_id=? AND source_system='<slug>' AND
source_ref=?`. If found → UPDATE; else → INSERT. Columns:
- organisations: `(tenant_id, name, slug, logo_url, status, source_system, source_ref)`
- sites: `(tenant_id, organisation_id, name, status, source_system, source_ref)`
- buildings: `(tenant_id, organisation_id, site_id, name, status, source_system, source_ref)`
- floors: `(tenant_id, site_id, building_id, name, layout_image_url, status, source_system, source_ref)`

Use `source_system = '<slug>'` so your rows coexist with other integrations in
the same tables. Resolve parents via the maps you build during the run
(src_id → freshly-upserted FMS id). Run inside a transaction; `dry_run` rolls back.

## B.5 FMS write layer — users (idempotent)

FMS table `users`, keyed by **`external_id`** (migration 054; VARCHAR(128),
**globally unique**). **Namespace it: `external_id = '<slug>:' + src_id`.** This
is critical — the unique index is global, so a bare source id could collide with
another integration's user. The namespace keeps them distinct.

- `SELECT id FROM users WHERE external_id = '<slug>:<src_id>'` → UPDATE else INSERT.
- INSERT columns: `(external_id, tenant_id, organisation_id, username, password,
  name, lname, email, mobile, designation, role, status, is_approved)` with
  `role='employee'`.
- Resolve `organisation_id` from `org_src_id` against the organisations your
  hierarchy run just wrote (query
  `SELECT id, source_ref FROM organisations WHERE tenant_id=? AND source_system='<slug>'`).
- `username`: prefer email, else `<slug>-<src_id>`, else `<slug>-<src_id>-<rand>`
  (must be unique).
- `password`: a **non-bcrypt** random string (e.g. `'!<slug>-sso-nologin-'+rand`)
  so local login always fails — these are SSO-only accounts.
- If `email` is null → import with `status=0` (can't SSO).

> **SSO ↔ bridge link:** SSO (Part A) matches on **email** by default, so the
> `'<slug>:'` prefix is internal to the bridge's idempotency only and does not
> affect sign-in. (If you chose `RESOLVE_BY=external_id` in A.4, the handshake
> identity claim must be exactly `<slug>:<src_id>`.)

## B.6 Pantry (optional — only if your app has food/pantry orders)

If you don't have pantry data, skip entirely. If you do, aggregate per-day
counts and write them where the FMS dashboard reads them. The existing bridges
reuse the shared `embassy_pantry_daily` / `embassy_pantry_item_daily` tables
keyed by `FM_TENANT_ID` (zero migration). Ask the FMS admin to add your tenant
to the dashboard's `EMBASSY_TENANT_MAP` (`<fm_tenant>:<your_pantry_scope>`). If
you prefer isolation, request dedicated `<slug>_pantry_*` tables (a small FMS
migration + dashboard tweak) — otherwise reuse the shared ones.

## B.7 Behavior: multi-org discovery, cron, re-sync

- **Scope / multi-org:** your app likely has **many** orgs. `resolveOrgIds()`:
  if `<APP>_ORG_ID` is set to one id → `[that]` (targeted); else **discover all**
  from the source (`SELECT DISTINCT <org_id> FROM <your org table> WHERE <active>`)
  and loop them, all into the **one** `FM_TENANT_ID`. Resolve the list fresh each
  run so new orgs are picked up without a restart.
- **Cron:** a self-arming daily timer at `<APP>_SYNC_AT` (HH:MM). Each run:
  discover orgs → hierarchy for **all** orgs → users for **all** orgs →
  (optional) pantry. Gated behind `<APP>_SYNC_ENABLED=true`.
- **Re-sync semantics:** each run re-reads the **full snapshot** and UPSERTs —
  existing rows refreshed, new ones inserted, **nothing duplicated**. ⚠️ Rows
  that **disappear** from the source (deleted / out of scope) are **left frozen**
  in FMS, not deactivated. If you need decommissioning to propagate, add a
  "not-seen-this-run → `status=0`" pass.

## B.8 ENV — bridge
```ini
# --- service ---
PORT=4002                         # pick a free port (embassy=4000, sodexo=4001)
CORS_ORIGIN=*                     # lock to the FMS backend host in prod
BRIDGE_SECRET=<random-hex>        # X-Bridge-Secret required on every route except /health
BRIDGE_MODE=live                  # 'mock' = canned data, no DB touched

# --- source DB (read-only) ---
<APP>_DB_HOST=...
<APP>_DB_PORT=3306
<APP>_DB_USER=<read-only user>
<APP>_DB_PASSWORD=...
<APP>_DB_NAME=...
<APP>_DB_SSL=false
<APP>_DB_TIMEOUT_MS=8000

# --- sync scope ---
<APP>_SYNC_ENABLED=true
<APP>_SYNC_AT=03:00
<APP>_ORG_ID=                     # EMPTY = discover & sync ALL orgs; set one to pin
FM_TENANT_ID=<your OWN FM tenant> # MUST be distinct from every other integration's tenant

# --- optional pantry ---
<APP>_PANTRY_PC_ID=0              # 0/unset = skip pantry
<APP>_PANTRY_SYNC_DAYS=90

# --- FM DB (write target) ---
FM_DB_HOST=...
FM_DB_PORT=3306
FM_DB_USER=<fm write user>
FM_DB_PASSWORD=...
FM_DB_NAME=fms_db
FM_DB_CONNECTION_LIMIT=4
FM_DB_TIMEOUT_MS=8000
```
Generate `BRIDGE_SECRET`: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.

## B.9 HTTP endpoints (all require `X-Bridge-Secret`, except `/health`)
- `GET  /health` — mode + uptime (open).
- `GET  /org/list` — the org_ids a run would process (read-only; verify scope).
- `POST /org/import?tenant_id=[&org_id=][&dry_run=1][&only=hierarchy|users]` —
  default = all discovered orgs; `org_id=` targets one; `dry_run=1` rolls back.
- `POST /pantry/sync?pc_id=&tenant_id=[&days=90][&dry_run=1]` — if pantry.
- CLI: `npm run preview:users` (dry), `pull:users`, `pull:pantry`.

## B.10 Safety checks before go-live
1. **Global-PK check** on the source (this is what makes merging many orgs into
   one tenant safe): confirm the ids you use as `source_ref` / `external_id` are
   **globally unique**, not per-org sequences. If per-org, fold the org id into
   the key. (For IFMS, `SELECT org_id,MIN(pk),MAX(pk) FROM <org table> GROUP BY
   org_id;` — overlapping ranges = per-org.)
2. `FM_TENANT_ID` is **your own** FM tenant, distinct from every other
   integration, or the synced rows mix.
3. Source DB user is **read-only**.
4. `BRIDGE_SECRET` set; `.env` git-ignored; no real secrets committed.
5. `GET /org/list` then `preview:users` show the right scope before any write.

---

## What to request from the Socampus/FMS team
1. The FMS origin URL (`https://fms.example.com`).
2. SSO registration: append your `<slug>` to `SSO_APP_IDS` + set
   `SSO_<SLUG>_SECRET` (and confirm iss/aud/identity) — §A.4.
3. A dedicated **FM tenant id** provisioned for your app (for `FM_TENANT_ID`).
4. FM DB **write** credentials + network access from the bridge host to FM MySQL.
5. (If pantry) your tenant added to `EMBASSY_TENANT_MAP`, or dedicated pantry
   tables — §B.6.
6. Confirmation that FMS migrations **051** (source_ref), **054** (external_id),
   and (if pantry) **055** are applied on the target FMS — they should already be.

## Acceptance checklist
- [ ] Bridge is a separate process; source DB touched read-only; host app
      untouched.
- [ ] `GET /org/list` returns your orgs; `preview:users` shows the plan.
- [ ] A dry-run import, then a real import, populate FMS under `FM_TENANT_ID`
      with `source_system='<slug>'` and `external_id='<slug>:…'`.
- [ ] A test user exists in FMS with a matching email.
- [ ] Handshake → st_token → validate returns an FMS JWT; it authorizes an FMS
      API call; and the browser redirect path lands the user in FMS.
- [ ] Re-running the sync updates in place (no duplicates).
