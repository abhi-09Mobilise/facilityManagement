# FMS ↔ Embassy pantry integration — what FMS needs from the Embassy team

> **Status (25 Nov 2026):** items 1–3 below have been implemented on the
> Embassy side by the FMS team; see `embassy-side-changes.md` for the exact
> files, the API as built and the deployment steps. This file is kept as the
> original request for reference.

Context: an Embassy user lands in FMS via SSO, sees the menu of the pantry
that serves their location, places an order in FMS, and FMS forwards it to
Embassy. Embassy fulfils it and reports status changes back to FMS.

FMS already syncs pantry rooms, menus and room→pantry mappings from the
Embassy database (read-only) and has the status webhook ready
(`embassy-pantry-webhook.md`). Three things remain on the Embassy side.

---

## 1. Location in the SSO token (needed to pick the right pantry)

Today the SSO JWT carries only `sub` (Embassy user id). Please add the user's
current location as claims, using Embassy's own ids:

| Claim | Embassy table / column |
|---|---|
| `pc_id` | `0_org_pc.pc_id` (campus) |
| `block_id` | `0_org_pc_block.id` |
| `building_id` | `0_org_pc_building.id` |
| `floor_id` | `0_org_pc_floor.id` |
| `loc_id` | `0_org_pc_locations.id` (the room / seat location) |

Questions:
- How does Embassy know where the user is right now (assigned seat, last QR
  scan, profile default)? Can `loc_id` be absent? If so FMS will fall back to
  `floor_id`.
- Is the location fixed per user or can it change per session?

## 2. API for FMS to create a pantry order in Embassy

FMS needs an HTTP endpoint it can call when a user places an order.

What FMS can send (all ids are Embassy ids FMS already holds from the sync):

```json
{
  "fms_ref": "fms-10-000123",        // FMS's own order reference, for idempotency
  "user_id": 17319,                   // Embassy user id (SSO sub)
  "pc_id": 1,
  "pantry_loc_id": 2,                 // the pantry room (0_org_pc_locations.id, is_pntry=1)
  "delivery_loc_id": 1,               // the room to deliver to
  "items": [ { "item_id": 9, "qty": 2 }, { "item_id": 1, "qty": 1 } ],   // 60_food_item_master.item_id
  "remark": "optional free text"
}
```

What FMS needs back:

```json
{ "order_id": 638, "status": 2 }      // 60_pntry_order.order_id + initial ord_status
```

Please confirm:
- URL (dev/UAT and prod), method, and authentication (API key header? which name?).
- Exact request/response field names if different from the above.
- Whether `roster_id` (60_pntry_roster.id) is required. FMS can sync and send
  it if so.
- Error format and codes (e.g. item not on today's roster, pantry closed,
  user not allowed). FMS will show the message to the user.
- Idempotency: if FMS retries the same `fms_ref` after a timeout, will Embassy
  return the existing `order_id` instead of creating a second order?
- Can FMS cancel an order (endpoint), or is cancellation Embassy-side only?
- Timeouts / rate limits we should respect.

## 3. Status webhook (spec already provided)

Implement the call described in `embassy-pantry-webhook.md`: on every
`ord_status` change of an order created through the API above, `POST` to
FMS's webhook with the shared secret. FMS will share the secret for each
environment separately.

---

## What FMS will do once 1 and 2 are answered

- Read the location claims at SSO, resolve the pantry via the synced
  room→pantry mapping, and show only that pantry's menu.
- Create the order locally, call the Embassy API, store `order_id`.
- Update the order from the webhook and show live status in "My orders".
