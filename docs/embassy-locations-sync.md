# Embassy locations → FMS facilities (migration 061)

Goal: an employee books a room in FMS and, while the booking runs, orders from
the pantries Embassy mapped to that room. Admins enrich the room in FMS
(photo, size, type) and that must survive every sync. No double booking.

## Decision (current, 2026-12-16)

- **Embassy is the master of locations**; FMS mirrors them as `facilities`.
- FMS mirrors **only the rooms Embassy has flagged for FMS booking**
  (`is_fms_booking = 1` on the Embassy Location screen, "Book via FMS ?").
  Every mirrored room is bookable in FMS like any native facility.
- A room that is not flagged is simply **not mirrored at all** — it never
  appears in FMS. There is no "visible but not bookable" state and no
  per-room owner flag on the FMS side.
- Embassy's own room-booking module excludes `is_fms_booking = 1` rooms, so
  the two systems never offer the same room → no double booking.

> Design history: an earlier version mirrored every room and carried a
> `facilities.booking_owner` ('embassy' | 'fms') flag, showing unflagged rooms
> greyed-out. That was replaced on 2026-12-16 (abhi's "pantry booking fix"):
> mirror-only-when-flagged is simpler and needs no owner flag. The
> `booking_owner` column that migration 061 adds is now **unused** (left in
> place because 061 is already applied; harmless, always NULL).

## What syncs (bridge stage `locations`, `src/importLocations.js`)

A non-pantry Embassy location (`0_org_pc_locations`, `is_pntry = 0`,
`trash = 0`) with `is_fms_booking = 1` → one `facilities` row keyed on
`(tenant_id, source_system = 'embassy', source_ref = location id)`. Every such
row is active and bookable.

**While Embassy has no `is_fms_booking` column yet** the sync imports
**nothing** (`flagPresent: false`, zero rows) — it never guesses.

Ownership after the first insert:

| Field | Owner |
|---|---|
| site_id, floor_id, trash, source_name | sync |
| type, capacity, image_url, layout_json, description, rules, approver, hours, public_listed | FMS admin, never written again |
| name | follows Embassy only while `name == source_name` (an admin rename wins and is kept) |
| status | FMS admin (the first insert copies Embassy's status) |

A room that loses the flag (or is trashed) in Embassy drops out of the fetch and
`retireMissing()` sets `trash = 1` (never deleted, so bookings keep their FK);
flagged again → revived.

Run: daily worker when `EMBASSY_SYNC_LOCATIONS=true`; on demand
`POST /org/import?only=locations[&dry_run=1]`; CLI
`node src/scripts/pull_locations.js [--dry]`. Refuses to run until FMS
migration 061 is applied.

## FMS behaviour (backend + UI)

- Masters → Facilities: synced rows carry an "Embassy" chip; the delete button
  is hidden; the edit form locks the site and floor (managed in Embassy).
  Everything else edits normally.
- API guards: `PUT /facilities/:id` refuses a site/floor change on a synced row
  (422); `DELETE` refuses (409, "synced from Embassy… remove it in Embassy or
  set it inactive").
- Because only bookable rooms are mirrored, there is no booker-visibility or
  booking guard to apply — a synced room is a normal bookable facility.
- Pantry page: `GET /pantry-orders/booking` returns the caller's running booking
  with its facility's Embassy room id; the page preselects that room. A room
  served by several pantries shows once, with an "Order from: pantry A / pantry
  B" chooser. Orders link to the booking on the exact synced facility first
  (`facilities.source_ref = pantry_locations.source_ref`), then fall back to
  same floor / same site.

## Still needed from Embassy

The `is_fms_booking` column + "Book via FMS ?" control is NOT yet in Embassy.
Spec + ready patch: `docs/embassy-is-fms-booking-spec.md`. Until it ships, the
locations sync imports nothing. See also `docs/embassy-side-changes.md` for the
full list of pending Embassy-side items.

## Dev state (2026-12-16)

Migration 061 is applied on dev tenant 10. The locations sync currently imports
nothing live, because Embassy has no `is_fms_booking` column yet. (The 17 rows
created under the old design were test data; a sync under the new design would
retire any room not flagged `is_fms_booking = 1`.)
