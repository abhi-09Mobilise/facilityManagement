# FMS SSO — Integration Spec (for the integrating application)

This document tells **your application** how to sign a user into **FMS** (the
Facility Management System) without a second password. You mint a short-lived
signed token proving who the user is; FMS exchanges it for its own session
token. FMS already runs this exact flow for the "Embassy" app — your app is just
a new registered entry, no FMS code change.

Everything below is the real, current contract. Placeholders: replace `<slug>`
with the short id FMS assigns your app (e.g. `acme`), and
`https://fms.example.com` with the FMS origin FMS gives you.

---

## 1. The model (read this first)

It's an OAuth authorization-code handshake in miniature, with three tokens:

| Token | Who makes it | Signed with | Lifetime | Who sees it |
|---|---|---|---|---|
| **Handshake JWT** (assertion) | **Your app** | the **shared secret** you and FMS agree | ≤ 5 min | your server → FMS server |
| **st_token** (one-time code) | FMS | FMS's own secret (opaque to you) | 120 s, single-use, app-bound | passed through the browser |
| **FMS JWT** (session) | FMS | FMS's own secret (opaque to you) | ~12 h | your frontend, as `Bearer` on FMS APIs |

Two round-trips:

1. **Handshake** (server-to-server) — your backend sends FMS a Handshake JWT in
   the `Authorization` header. FMS verifies it, finds the matching FMS user, and
   returns an **st_token**.
2. **Validate** — the st_token is exchanged for a real **FMS JWT** (+ the user
   object). Your frontend stores the FMS JWT and uses it as a Bearer token on
   every subsequent FMS API call.

Why three tokens: your shared secret only ever signs the handshake, server-side.
FMS's own signing secret never leaves FMS. The st_token is single-use and
short-lived so it can safely travel through the browser between the two calls.

**Hard prerequisite:** the user must **already exist in FMS** (created by the
employee sync or an admin). SSO authenticates, it does **not** auto-create
accounts. The identity in your Handshake JWT must match an existing FMS user
(by email, by default — see §4).

---

## 2. What you must build (your side)

1. A **server-side** step that, when your signed-in user chooses to open FMS,
   mints a Handshake JWT (§3) and `POST`s it to the FMS handshake endpoint (§5.1).
   > Mint it on the **server**. Never in the browser — that would expose the
   > shared secret.
2. Get the returned `st_token` into the browser and call **validate** (§5.2) to
   receive the FMS JWT. Then use that FMS JWT as `Authorization: Bearer <jwt>`
   on FMS API calls, or hand the browser to FMS's own UI.

---

## 3. The Handshake JWT you must mint

- **Algorithm:** `HS256` (symmetric, shared secret) — default and simplest.
  `RS256` is also supported if you'd rather sign with your private key and give
  FMS only your public key (see §4).
- **Signing key:** the shared secret agreed with FMS (HS256), or your RSA
  private key (RS256).
- **Claims:**

| Claim | Required | Value |
|---|---|---|
| `email` | ✅ (default identity claim) | the user's email — **must equal an FMS user's email**, case-insensitive |
| `iss` | ✅ | the issuer FMS registered for you (defaults to your `<slug>`) |
| `aud` | ✅ | `fms` (unless FMS tells you another audience) |
| `iat` | ✅ (auto) | issued-at; FMS rejects tokens older than **5 minutes** by `iat` |
| `exp` | ✅ (auto) | expiry; keep it short, e.g. 120 s |
| `sub` | optional | your internal user id (useful if resolving by `external_id`, §4) |
| `jti` | optional | a unique id (good hygiene) |

> `iss` and `aud` are **verified** — if they don't match what FMS registered for
> you, verification fails. `iat`/`exp` are added automatically by any JWT library
> when you set an expiry; just keep the token's age under 5 minutes.

**Node example (your backend):**

```js
const jwt = require('jsonwebtoken');

const handshakeJwt = jwt.sign(
  { email: user.email },                 // identity FMS resolves on
  process.env.FMS_SSO_SHARED_SECRET,     // the secret you agreed with FMS
  {
    algorithm: 'HS256',
    issuer:   'acme',                    // = your <slug> (or the issuer FMS set)
    audience: 'fms',
    expiresIn: 120,                      // seconds — short-lived
    // iat is added automatically; keep total age < 5 min
  },
);
```

---

## 4. What FMS needs from you (one-time registration)

Give the FMS admin these so they can register your app (FMS sets env vars, no
code change):

| Item | Env var FMS sets | Default | Notes |
|---|---|---|---|
| Your slug | added to `SSO_APP_IDS` | — | e.g. `acme`; becomes your URL path |
| Algorithm | `SSO_ACME_ALG` | `HS256` | `HS256` or `RS256` |
| Shared secret (HS256) | `SSO_ACME_SECRET` | — | strong random; **agree out-of-band** |
| Public key (RS256) | `SSO_ACME_PUBLIC_KEY` | — | PEM, if you sign with a private key |
| Issuer | `SSO_ACME_ISSUER` | your slug | must equal your JWT `iss` |
| Audience | `SSO_ACME_AUDIENCE` | `fms` | must equal your JWT `aud` |
| Identity claim | `SSO_ACME_IDENTITY` | `email` | which JWT claim carries the identity |
| Resolve by | `SSO_ACME_RESOLVE_BY` | `email` | `email` → match `users.email`; `external_id` → match `users.external_id` |
| Post-login landing | `SSO_ACME_POST_LOGIN` | `/overview` | only used by the cookie/`land` variant (§5.3) |
| Enabled | `SSO_ACME_ENABLED` | `true` | set `false` to disable without removing |

Decide **how users are matched**:
- **By email (default):** your JWT's `email` claim is looked up against FMS
  `users.email`. Simplest — use this unless emails differ between systems.
- **By external_id:** set `SSO_ACME_IDENTITY` + `SSO_ACME_RESOLVE_BY=external_id`;
  then the identity claim must equal the FMS `users.external_id` your sync wrote.

---

## 5. Endpoints

Base: `https://fms.example.com/api/sso`. All SSO routes are rate-limited
(**60 requests/minute/IP**). None require an existing FMS session — these *are*
the sign-in.

### 5.1 Handshake — `POST /api/sso/<slug>`

Server-to-server. Proves the user; returns a single-use st_token.

**Request**
```
POST /api/sso/acme
Authorization: Bearer <your Handshake JWT>
```
(no body needed)

**200**
```json
{
  "status": true,
  "data": {
    "st_token": "<opaque single-use token>",
    "redirect_url": "https://fms.example.com/sso/acme"
  },
  "msg": "..."
}
```
- `st_token` — hand this to step 5.2 within 120 s.
- `redirect_url` — the FMS SPA page that will consume the token if you prefer to
  let FMS's own frontend do the exchange (append `?token=<st_token>` and send the
  browser there). For a programmatic integration, ignore it and call validate
  yourself.

**Errors**
- `404 { "status": false, "msg": "Unknown SSO application" }` — slug not
  registered or disabled.
- `401 { "status": false, "msg": "Unauthorized" }` — bad/expired signature,
  wrong `iss`/`aud`, token older than 5 min, missing identity claim, **or** the
  user isn't provisioned / is inactive in FMS. (Deliberately generic — it won't
  tell you which, to avoid leaking account state. See the FMS `[sso-audit]` log
  for the precise reason during integration.)

### 5.2 Validate — `POST /api/sso/<slug>/validate`

Exchanges the st_token for the FMS session token. **This is the call that returns
the FMS JWT your app uses.**

**Request**
```
POST /api/sso/acme/validate
Content-Type: application/json

{ "token": "<st_token>" }
```
(`st_token` is also accepted as the key name)

**200**
```json
{
  "status": true,
  "data": {
    "token": "<FMS JWT>",
    "user": {
      "id": 123, "username": "...", "name": "...", "lname": "...",
      "email": "...", "role": "employee",
      "tenant_id": 11, "tenant_name": "...",
      "organisation_id": 5, "organisation_name": "...",
      "department_id": null
    }
  },
  "msg": "SSO sign-in successful"
}
```
Store `data.token` and send it as `Authorization: Bearer <token>` on all FMS API
calls. Treat it as opaque; it lasts ~12 h.

**Errors**
- `401 "Invalid or expired sign-in token"` — st_token bad/expired (>120 s).
- `401 "Sign-in token already used"` — st_tokens are **single-use**.
- `401 "Token not valid for this application"` — st_token was issued for a
  different slug.
- `403 "Account is unavailable"` — the FMS user became inactive between calls.

### 5.3 (Alternative) Cookie landing — `GET /api/sso/<slug>/land?token=<st_token>`

If you just want to drop the user into **FMS's own web UI** (not call FMS APIs
yourself), skip 5.2 and send the browser here instead. FMS validates the
st_token, sets an **HttpOnly** session cookie (`fm_session`), and `302`-redirects
to the app's post-login path (`/overview` by default). On any failure it
redirects to `/login?sso_error=1`. Use **either** 5.2 (you hold the token) **or**
5.3 (FMS holds a cookie) — not both.

---

## 6. End-to-end example (the 2-call path)

```bash
# 1) Your BACKEND mints the Handshake JWT (see §3), then:
curl -sS -X POST https://fms.example.com/api/sso/acme \
  -H "Authorization: Bearer $HANDSHAKE_JWT"
# -> { "data": { "st_token": "eyJ...", "redirect_url": "..." } }

# 2) Exchange the st_token (your backend or frontend) for the FMS session token:
curl -sS -X POST https://fms.example.com/api/sso/acme/validate \
  -H "Content-Type: application/json" \
  -d '{ "token": "eyJ..." }'
# -> { "data": { "token": "<FMS JWT>", "user": {...} } }

# 3) Use the FMS JWT on FMS APIs:
curl -sS https://fms.example.com/api/<something> \
  -H "Authorization: Bearer <FMS JWT>"
```

---

## 7. Security requirements (non-negotiable)

- **Mint the Handshake JWT server-side only.** The shared secret must never
  reach the browser.
- **Short handshake tokens:** `exp` within ~120 s; FMS rejects anything older
  than **5 minutes** by `iat`. Keep both servers' clocks in sync (±60 s allowed).
- **Shared secret:** high-entropy random, stored in your secrets manager / env,
  never committed to source control, rotated periodically (coordinate rotation
  with FMS so both sides change together).
- **st_token:** single-use and 120 s — complete the validate call promptly; do
  not log it, cache it, or retry a used one.
- **Transport:** HTTPS only.
- **Provisioning:** SSO never creates FMS users. If a user should have access,
  ensure they exist in FMS first (sync/admin) with a matching email/external_id.

---

## 8. Quick checklist

- [ ] Agree a slug + shared secret (or exchange an RSA public key) with FMS.
- [ ] FMS registers you (`SSO_APP_IDS` + `SSO_<SLUG>_*`) and confirms your
      `iss`/`aud`/identity settings and the FMS origin URL.
- [ ] Confirm your users exist in FMS with matching email (or external_id).
- [ ] Mint a Handshake JWT server-side (HS256, `email`+`iss`+`aud`, ~120 s).
- [ ] `POST /api/sso/<slug>` with it → get `st_token`.
- [ ] `POST /api/sso/<slug>/validate` with the st_token → get the FMS JWT.
- [ ] Call FMS APIs with `Authorization: Bearer <FMS JWT>`.

A ready-to-run Postman collection for these calls lives beside this file:
`FMS SSO Integration.postman_collection.json`.
