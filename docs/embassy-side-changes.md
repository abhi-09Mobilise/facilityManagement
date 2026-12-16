# Embassy-side changes for the FMS pantry integration

What was added to the Embassy Laravel backend (`embassy-backend`) so that FMS
can place pantry orders for Embassy users and receive their status. Nothing
existing was removed; four files got small additions.

One shared secret (`FMS_SSO_SECRET` on Embassy = `EMBASSY_SHARED_SECRET` on
FMS) covers the SSO handshake, the order API and the status webhook.

The FMS side of the same flow (page, endpoints, env) is in `fms-pantry-orders.md`.

## New files

| File | Purpose |
|---|---|
| `app/Http/Middleware/FmsSharedSecret.php` | Auth for calls from FMS: header `X-FMS-Secret` (or Bearer) must equal `services.fms.secret`. Alias `fms.secret`. |
| `app/Http/Controllers/Api/FmsPantryController.php` | `POST /api/fms/pantry/order` (create order for an Embassy user), `GET /api/fms/pantry/order/{id}` (status). |
| `app/Services/FmsWebhookService.php` | Sends the status webhook to FMS after the HTTP response (never blocks the pantry screen; failures only logged). |
| `database/migrations/2026_11_25_100000_create_60_pntry_order_ext_ref_table.php` | Table `60_pntry_order_ext_ref` (order_id, source, ext_ref, ext_user_id): makes order creation idempotent on FMS's reference. |

## Edited files

| File | Change |
|---|---|
| `bootstrap/app.php` | `use` + middleware alias `fms.secret`. |
| `config/services.php` | New `fms` block: `secret`, `webhook_url`, `webhook_secret`, `timeout` (secrets default to `FMS_SSO_SECRET`). |
| `routes/api.php` | Route group `/api/fms/...` behind `fms.secret`. |
| `app/Http/Controllers/Meal/PantryMgmtController.php` | In `OrderStatusUpdate`, one call after the status is saved: `FmsWebhookService::notifyStatus(...)`. |
| `app/Http/Controllers/Api/SsoController.php` | Handshake JWT now also carries `sub` (user id), `pc_id`, `pc_ids`, and `loc_id` when the frontend passes one. |

## Deployment (Embassy dev, then prod)

1. Pull the code.
2. `.env`: add `FMS_WEBHOOK_URL`
   - dev: `https://fmsdev.onmobilise.com/api/webhooks/embassy/pantry-order`
   - prod: `https://fms.onmobilise.com/api/webhooks/embassy/pantry-order`
   `FMS_SSO_SECRET` must already be set (same value as FMS `EMBASSY_SHARED_SECRET`).
3. `php artisan migrate --path=database/migrations/2026_11_25_100000_create_60_pntry_order_ext_ref_table.php`
4. If config is cached: `php artisan config:clear` (or `config:cache`), then restart PHP-FPM / the app.

Without step 2 the webhook is silently off (orders still work). Without step 3
`POST /api/fms/pantry/order` fails because the reference table is missing.

## Order API as implemented

```
POST /api/fms/pantry/order
X-FMS-Secret: <shared secret>
{
  "fms_ref": "fms-10-000123",      // FMS order reference; same ref again -> same order (duplicate: true)
  "user_id": 17319,                // Embassy user id (1_user_master.id)
  "pc_id": 1,                      // OPTIONAL — derived from the pantry room when absent; if sent it must match
  "pantry_loc_id": 2,              // pantry room (0_org_pc_locations.id, is_pntry = 1)
  "delivery_loc_id": 1,            // room to deliver to
  "items": [ { "item_id": 9, "qty": 2 } ],
  "remark": "optional"
}
-> 200 { status: true, data: { order_id, status: 2, roster_id, items: [...] } }
-> 422 { status: false, msg }   pantry not found / campus inactive / pantry does not serve
                                 the room / item not on today's menu / unknown user
-> 401 bad secret, 503 secret not configured
```

`pc_id` is optional because FMS holds Embassy room ids (from its sync) but no
campus ids; the campus is read from the pantry room (`0_org_pc_locations.pc_id`).

Checks mirror the QR flow (`PantryMgmtController::placeOrder`): campus active,
pantry on that campus, `60_pntry_loc_map` says the pantry serves the room
(`loc_id` 0 = every room), today's roster exists, every item is on it. The order
is created with `ord_status = 2`, `ordr_type = 1`, the user's name/mobile from
`1_user_master`, and the same FCM + SMS notifications to pantry managers.

```
GET /api/fms/pantry/order/{order_id}
-> { order_id, status, dlvrd_on, order_date, fms_ref, items: [...] }
```

## Status webhook as implemented

Fires from `OrderStatusUpdate` for every pantry order (FMS ignores orders it
did not create). Payload:

```json
{ "event_id": "po-638-6-1763467232", "order_id": 638, "status": 6, "at": "2026-11-18 18:10:32", "pc_id": 1 }
```

`status` is the raw `ord_status` (2, 4, 6, 9, 3). `at` is `dlvrd_on` for status 6,
otherwise the time of the change.

## SSO claims as implemented

```json
{ "iss": "embassy", "aud": "fms", "sub": "17319", "email": "...", "pc_id": 1, "pc_ids": [1], "loc_id": 2, "iat": ..., "exp": ..., "jti": "..." }
```

`loc_id` is present only when the frontend sends `loc_id` with `POST /api/sso/initiate`
(e.g. when the handshake starts from a QR / location page). `pc_id` is the user's
campus when they have exactly one; with several, the one the frontend passes as
`pc_id` (must be among theirs), else 0.

## Still needed from Embassy (as of 2026-12-16)

1. **Referer gate — DONE.** The `/be/api/fms/*` path is now exempt from the server-side
   Referer check (verified 2026-12-16: a call with a Referer header returns 401 from the
   fms.secret middleware instead of the gate's 403). FMS server-to-server calls reach Embassy.
2. **`.env`** (status UNKNOWN — must be confirmed with Embassy, not assumed):
   `FMS_WEBHOOK_URL=https://fmsdev.onmobilise.com/api/webhooks/embassy/pantry-order`.
   Embassy's `FmsWebhookService` is a no-op when this is unset (verified in code:
   `app/Services/FmsWebhookService.php` line 23/29), so without it order status never
   comes back to FMS. The local Embassy `.env` does NOT have this line (only
   `FMS_SSO_SECRET`); whether the DEV server `.env` has it is not visible from here.
   To confirm properly: place an order, then change that order's status INSIDE Embassy
   (a pantry manager accepts / delivers it). Only then does the webhook fire. If the FMS
   `pantry_orders` row updates to match, the URL is set; if it stays at 'confirmed' after
   Embassy moved it on, the URL is missing. A freshly-confirmed order with null
   accepted_at/delivered_at proves NOTHING — it just means nobody has advanced it yet.
3. **`is_fms_booking` flag** (still needed — see `docs/embassy-is-fms-booking-spec.md`):
   raise the PR on `embassy/rohit` (backend migration 2026_12_15_100000 + `LocationController`
   + `WorkplaceBookingController`, Angular "Book via FMS ?" dropdown) and run `php artisan migrate`.
   Design change 2026-12-16: FMS now mirrors ONLY rooms where `is_fms_booking = 1`, and every
   mirrored room is bookable in FMS. Until this column exists in Embassy, the locations sync
   imports NOTHING (no room becomes a bookable FMS facility). No FMS-side change when it goes live.
