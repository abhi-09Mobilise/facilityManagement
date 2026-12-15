# Embassy locations → FMS facilities (migration 061)

Goal: an employee books a room in FMS and, while the booking runs, orders from
the pantries Embassy mapped to that room. Admins enrich the room in FMS
(photo, size, type) and that must survive every sync. No double booking.

## Decision

- **Embassy is the master of locations**; FMS mirrors them as `facilities`.
- **FMS is the booking owner** for rooms Embassy flags for FMS. Embassy's own
  room-booking module is unused for org 13 (0 bookings; last booking anywhere
  May 2025), so there is no clash today, and the flag keeps it that way.
- The flag lives in **Embassy** (`is_fms_booking`, see "Embassy side" below);
  FMS keeps a read-only copy in `facilities.booking_owner`. Never two masters.

## What syncs (bridge stage `locations`, `src/importLocations.js`)

Every non-trashed, non-pantry Embassy location (`0_org_pc_locations`,
`is_pntry = 0`) → one `facilities` row keyed on
`(tenant_id, source_system = 'embassy', source_ref = location id)`.

| Embassy `is_fms_booking` ("Book via FMS ?") | `booking_owner` | row |
|---|---|---|
| 1 | `fms` | active, bookable in FMS |
| 0, or column not deployed in Embassy yet | `embassy` | active and listed like any other room; bookers see it greyed "Booked via Embassy"; usable for the pantry link; never bookable in FMS |

No guessing: while Embassy's DB has no `is_fms_booking` column, every room is
imported as `embassy` and the sync result says `flagPresent: false`.

Ownership after the first insert:

| Field | Owner |
|---|---|
| site_id, floor_id, trash, source_name, booking_owner | sync |
| type, capacity, image_url, layout_json, description, rules, approver, hours, public_listed | FMS admin, never written again |
| name | follows Embassy only while `name == source_name` (an admin rename wins) |
| status | FMS admin (the first insert copies Embassy's status); an owner flip never touches it |

Gone from Embassy → `trash = 1` (never deleted, bookings keep their FK);
back again → revived.

Run: daily worker when `EMBASSY_SYNC_LOCATIONS=true`; on demand
`POST /org/import?only=locations[&dry_run=1]`; CLI
`node src/scripts/pull_locations.js [--dry]`. Refuses to run until FMS
migration 061 is applied.

## FMS behaviour (backend + UI)

- Masters → Facilities: synced rows carry a chip "Embassy · booking: FMS /
  Embassy"; the delete button is hidden; the edit form shows an info banner
  and locks the floor (site was already locked on edit). Everything else edits
  normally.
- API guards: `PUT /facilities/:id` refuses a site/floor change on a synced
  row (422); `DELETE` refuses (409).
- Bookers (employee/approver) see `booking_owner = 'embassy'` rooms in the
  picker, greyed out with "Booked via Embassy" and not selectable; the type
  cards count them separately ("N via Embassy"). Public pages and the kiosk
  exclude them. `POST /bookings` and `GET /bookings/check` answer 422 for
  such a room whatever the client sends.
- Pantry page: `GET /pantry-orders/booking` returns the caller's running
  booking with its facility's Embassy room id; the page preselects that room
  and says so. A room served by several pantries shows once, with an "Order
  from: pantry A / pantry B" chooser. Orders link to the booking on the exact
  synced facility first (`facilities.source_ref = pantry_locations.source_ref`),
  then fall back to same floor / same site.

## Embassy side (code written on branch `embassy/rohit`, PR to raise)

Backend `embassy-backend`:

- `database/migrations/2026_12_15_100000_add_is_fms_booking_to_0_org_pc_locations.php`:
  `0_org_pc_locations.is_fms_booking TINYINT(1) NOT NULL DEFAULT 0` (guarded, idempotent).
- `Setups/Organisation/LocationController`: saves `is_fms_booking` from the Location
  form (only when sent), returns it in the list and edit payloads, and
  `getLocationBookingList` excludes `is_fms_booking = 1`.
- `Communication/WorkplaceBookingController`: the two room pickers of Embassy's own
  booking exclude `is_fms_booking = 1`.

Frontend `ng-embassy`, Location add/edit screen: dropdown "Book via FMS ?" (Yes/No,
default No) and a matching column in the locations list.

Until that PR is live the column does not exist in Embassy's DB, so the bridge imports
every room as `embassy`-owned (nothing bookable in FMS). When it goes live nothing
changes on the FMS side: the next sync reads the flag.

Optional later: `POST /api/fms/location/{id}/booking-owner` so an FMS admin
can flip the flag from FMS (FMS calls Embassy, Embassy stays the master).

## Dev state (2026-12-15)

Applied on dev tenant 10: 17 facilities, all `embassy`-owned (active, visible,
not bookable) until Embassy's `is_fms_booking` is live and ticked per room. Tests: `scratchpad/locations_sync_e2e.js` (23 checks, sync rules),
`scratchpad/facilities_061_e2e.js` (guards, visibility, booking guard,
pantry link).
