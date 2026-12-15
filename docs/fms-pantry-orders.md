# FMS pantry orders (FM → Embassy)

How an Embassy user orders from a pantry inside FMS, and how the status comes
back. This is the FMS half; the Embassy half is in `embassy-side-changes.md`,
the webhook contract in `embassy-pantry-webhook.md`.

## The flow

```
Embassy user ──SSO──▶ FMS  /pantry page
                        │ 1. pick the room you are in   (pantry_locations, synced)
                        │ 2. pick items                 (pantry_menu_items, synced)
                        │ 3. Place order
                        ▼
                 pantry_orders (status pending_sync)
                        │ POST <EMBASSY_API_URL>/fms/pantry/order   X-FMS-Secret
                        ▼
                     Embassy creates 60_pntry_order ──▶ pantry team app
                        │ returns order_id
                        ▼
                 pantry_orders.status = confirmed, external_ref = order_id
                        ▲
                        │ every status change: POST /api/webhooks/embassy/pantry-order
                        │ confirmed → accepted (4) → dispatched (6) → delivered (9); cancelled (3)
```

Only orders placed from FMS exist in `pantry_orders`. Embassy's own in-app
orders never appear (the webhook answers `ignored` for unknown ids).

## What is synced vs. what is live

| Data | Where it lives in FMS | How it gets there |
|---|---|---|
| Pantry rooms (floor-wise) | `pantries` (`source_system='embassy'`, `source_ref` = Embassy room id) | bridge daily sync / `POST /org/import?only=pantry` |
| Rooms each pantry serves | `pantry_locations` (`source_ref` = Embassy room id, `is_wildcard=1` = every room) | same |
| Menu | `pantry_menu_items` (`source_ref` = Embassy `item_id`) | same |
| Orders | `pantry_orders`, `pantry_order_items` | created live by FMS, sent to Embassy |
| Status | `pantry_orders.status` + `*_at` columns, `pantry_order_events` audit | webhook from Embassy |

Migrations: 055 (pantry sync columns + `pantry_locations`), 056 (order tables),
057 (status vocabulary), 058 (`pantry_orders.booking_id`). All four are applied
on dev `fms_db`.

## Feedback

There is no separate pantry feedback. The user rates the **booking** as today
(`facility_ratings`: stars + comment + tags, from My bookings or the
post-checkout email) and mentions the food in the comment. To trace such a
comment to the pantry, every order placed while one of the user's approved
bookings is running carries that booking's id (`pantry_orders.booking_id`,
migration 058; chosen automatically, preferring a booking on the delivery
room's floor, then site, then the latest started). So:

```
facility_ratings.booking_id → bookings → pantry_orders (booking_id) → pantry, room, items
```

Orders placed outside any booking keep `booking_id` NULL and are still allowed.

Quick tags on the rate form are free-form with suggestions
(`backend/src/utils/ratingTags.js`, `frontend/src/components/TagInput.tsx`):
the tenant's own tags by usage plus a starter set (incl. "Good food",
"Food not good"), case-insensitive de-duplication, existing spelling reused,
30 chars / 10 tags, "Did you mean…?" on near misses. Endpoints:
`GET /api/ratings/tags?q=` (signed in) and `GET /public/ratings/:token/tags?q=`
(email link). The dashboard's "Most mentioned" counts tags case-insensitively.
The order API returns a `booking` object (id, title, facility_name, start/end)
and the My orders card shows "During booking #N · <facility>".

Every rating is also pushed to Embassy as-is (stars, comment, tags, user,
location, pantry orders of the booking) through the FMS → Embassy feedback
webhook; Embassy maps it into its Feedback Management. See
`fms-feedback-webhook.md`.

## Backend

Module `backend/src/modules/pantryOrders/`, mounted at `/api/pantry-orders`
(all routes need a normal FMS JWT):

| Method | Path | Who | What |
|---|---|---|---|
| GET | `/locations` | any user | rooms the caller can order to, each with the pantry that serves it (tenant-scoped) |
| GET | `/menu?location_id=` | any user | that pantry's current menu |
| POST | `/` | any user | place an order: `{ location_id, items:[{menu_item_id, quantity}], notes? }` |
| POST | `/:id/retry` | owner / admin | re-send a `failed` order (same `fms_ref`, so Embassy never creates it twice) |
| GET | `/mine` | any user | the caller's orders, newest first, with items |
| GET | `/:id` | owner / admin | one order |
| GET | `/` | tenant_admin, org_admin, super_admin | every order in the tenant (`?status=`, `?limit=`) |

Responses from `POST /`:

| Case | HTTP | `data.status` | `data.sync_error` |
|---|---|---|---|
| Embassy accepted | 201 | `confirmed` | – |
| Embassy rejected (item not on today's menu, pantry does not serve the room, …) | 422, `msg` = Embassy's message | `failed` | the message |
| Embassy unreachable / timeout / 5xx | 502 | `failed` | reason |
| `EMBASSY_API_URL` or secret missing | 503 | – (nothing stored) | – |
| Caller's FMS user has no numeric `users.external_id` | 409 | – | – |

A `failed` order is kept and shown with a Retry button. Retry sends the same
`fms_ref` (`fms-<order id>`), and Embassy's `60_pntry_order_ext_ref` makes
that idempotent.

What FMS sends to Embassy (`backend/src/utils/embassyClient.js`):

```json
{
  "fms_ref": "fms-123",
  "user_id": 1,                 // users.external_id of the FMS user (Embassy user id)
  "pantry_loc_id": 2,           // pantries.source_ref
  "delivery_loc_id": 1,         // pantry_locations.source_ref (or the pantry room itself for the "every room" entry)
  "items": [ { "item_id": 1, "qty": 2 } ],   // pantry_menu_items.source_ref
  "remark": "optional"
}
```

`pc_id` is not sent; Embassy derives the campus from the pantry room.

Status words (`backend/src/modules/pantryOrders/status.js`, shared with the
webhook receiver): `pending_sync`, `confirmed`, `accepted`, `dispatched`,
`delivered`, `cancelled`, `failed`.

### Environment (backend `.env`)

```
EMBASSY_SHARED_SECRET=...                                  # already set; also used for SSO + webhook
EMBASSY_API_URL=https://embassydev.mobilisepro.com/be/api  # dev. Empty = ordering disabled (503)
EMBASSY_API_TIMEOUT_MS=8000                                # optional
```

Local Embassy copy: `EMBASSY_API_URL=http://localhost/embassy-backend/public/api`.

## Frontend

- Page `frontend/src/pages/pantry/PantryOrderPage.tsx`, route `/pantry`, sidebar
  "Pantry" (Booking group, every role).
- Room preselection: `?location_id=<FM id>` → `?loc=<Embassy room id>` → last
  used (localStorage) → first. The SSO landing can redirect to
  `/pantry?loc=<loc_id from the Embassy token>` once that claim is wired
  through on the FMS SSO side.
- "My orders" polls every 15 s while any order is still moving.

## Testing

- `scratchpad/pantry_orders_e2e.js` (session scratchpad): starts a temp FMS
  backend on :4098 against dev `fms_db` and a fake Embassy on :4097; covers
  place / reject / timeout / retry / webhook flow / scoping, and deletes what
  it created. Passed 2026-12-08.
- Against the real Embassy dev: needs the Embassy-side code deployed first
  (see `embassy-side-changes.md`), then set `EMBASSY_API_URL` on the FMS dev
  `.env` and restart `Fmsdev`. The first real order will SMS the pantry
  managers of that pantry — place it knowingly.

### Local testing without Embassy (fake Embassy)

`backend/scripts/fake-embassy.js` stands in for Embassy on your machine: it
accepts the order call, answers like Embassy does, and then plays the status
webhooks back into FMS (accepted → dispatched → delivered) so the order moves
by itself in the UI. No Embassy server, no SMS.

```
# terminal 1 (backend folder)
node scripts/fake-embassy.js

# backend/.env (then restart the FMS backend)
EMBASSY_API_URL=http://127.0.0.1:4097

# UI: login → Pantry → pick a location → order → watch "My orders"
```

Knobs: `FAKE_EMBASSY_STEP_MS` (seconds between status steps, default 8000),
`FAKE_EMBASSY_MODE=reject|down` to see the failure/retry path,
`FAKE_EMBASSY_AUTOPLAY=0` to fire webhooks by hand instead:

```
curl -X POST http://127.0.0.1:4002/api/webhooks/embassy/pantry-order \
  -H "Content-Type: application/json" -H "X-Embassy-Webhook-Secret: <EMBASSY_SHARED_SECRET>" \
  -d '{"order_id": 90001, "status": 9}'
```

Put `EMBASSY_API_URL` back to the real value before building for a server.

## Not done yet (next steps)

1. FMS SSO landing: read `loc_id` / `pc_id` from the Embassy token and send the
   user to `/pantry?loc=...`. The dev server's SSO controller is not in git
   yet (see the deploy note in the team chat), so this waits for that code to
   be brought into the repo.
2. Dashboard widget from `pantry_orders` (counts by status, today's orders).
3. Embassy-side receiver for the feedback webhook (`POST /api/fms/feedback`, Embassy team).
