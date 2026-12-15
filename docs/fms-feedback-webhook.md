# FMS → Embassy feedback webhook

FMS pushes every facility rating to Embassy as it is saved, so it can be shown
in Embassy's Feedback Management. FMS sends its data as-is; **Embassy decides
how it maps into its own categories / questions**. FMS remains the source of
truth and its own dashboard reads `facility_ratings` directly, so a failed push
never hides feedback in FMS.

Counterpart of the Embassy → FMS pantry-order status webhook
(`embassy-pantry-webhook.md`). Same shared secret.

## Scope

Only feedback given by **Embassy users** is sent: users the Embassy employee
sync created (`users.external_id` = Embassy `1_user_master.id`). Ratings by
users of any other tenant or source (e.g. Sodexo) never leave FMS and carry no
sync state.

## Endpoint Embassy exposes

```
POST <EMBASSY_API_URL>/fms/feedback        e.g. https://embassydev.mobilisepro.com/be/api/fms/feedback
X-FMS-Secret: <shared secret>              (same as the pantry order API; middleware fms.secret)
Content-Type: application/json
```

Respond `200 {"status": true}` once the payload is stored. Any non-2xx or a
network failure makes FMS retry later (see **Delivery**). Respond `4xx` with
`{"status": false, "msg": "..."}` for a payload Embassy cannot accept; FMS
records the message and retries up to 20 times, so fix the data or the mapping
and it will go through.

## Payload

One rating = one message. A user may change their rating later; the same
`rating.id` then arrives again with `event: "feedback.updated"` and a new
`event_id`. Treat `rating.id` as the idempotency key: update the earlier
record instead of creating a second one.

```json
{
  "event_id": "fb-123-1765350000",
  "event": "feedback.created",              // or "feedback.updated"
  "sent_at": "2026-12-10T09:15:00.000Z",
  "tenant": { "id": 10, "name": "Embassy" },
  "rating": {
    "id": 123,
    "stars": 4,                              // 1..5
    "comment": "Room was fine, the food was cold",
    "tags": ["Clean & ready", "Food not good"],
    "created_at": "2026-12-10 09:14:58",
    "updated_at": "2026-12-10 09:14:58"
  },
  "user": {
    "fms_id": 2,
    "embassy_user_id": 1,                    // 1_user_master.id (null if the FMS user is not an Embassy user)
    "name": "Puneet Yadav",
    "email": "puneet.yadav@mobilise.co.in"
  },
  "booking": {
    "id": 131,
    "title": "Weekly review",
    "start_at": "2026-12-10 05:14:09",
    "end_at": "2026-12-10 06:44:09",
    "checked_in_at": "2026-12-10 05:16:00",
    "checked_out_at": "2026-12-10 06:40:00",
    "facility": { "id": 1, "name": "Conference Room", "type": "meeting_room" }
  },
  "location": {
    "site_name": "N1 Block",
    "building_name": "Tower A",
    "floor_name": "7th Floor",
    "embassy_block_id": 1,                   // 0_org_pc_block.id   (null if not an Embassy-synced site)
    "embassy_building_id": 5,                // 0_org_pc_building.id
    "embassy_floor_id": 7                    // 0_org_pc_floor.id
  },
  "pantry_orders": [                         // orders placed during this booking (may be empty)
    {
      "fms_order_id": 6,
      "embassy_order_id": 90001,             // 60_pntry_order.order_id
      "status": "delivered",
      "pantry_name": "Office pantry",
      "pantry_room_id": 2,                   // 0_org_pc_locations.id of the pantry
      "delivery_room_id": 1,                 // 0_org_pc_locations.id of the room
      "delivery_room_name": "Breakout Area 1",
      "ordered_at": "2026-12-10 05:30:00",
      "delivered_at": "2026-12-10 05:50:00",
      "items": [ { "embassy_item_id": 1, "name": "Aloo Tamatar Rassa", "qty": 2 } ]
    }
  ]
}
```

Campus (`pc_id`) is not sent: FMS holds block / floor ids, and Embassy can
derive the campus from the block (`0_org_pc_block.pc_id`).

Suggested mapping on the Embassy side (Embassy's call): one `55_fb_submission`
with `fb_module = 'FMS'`, `ref_id = rating.id`, `source = 'FMS'`, the user and
location ids above, plus `55_chklist_q_rspns` rows — e.g. `stars` against the
"overall experience" question, and against a Food Service question when
`pantry_orders` is non-empty or a food tag is present. With `source = 'FMS'`
the dashboard's "Feedback by Source" shows FMS feedback separately.

## Delivery (FMS side)

- Sent right after the rating is saved, in the background
  (`backend/src/utils/feedbackWebhook.js`), from both entry points: My bookings
  and the email rate link.
- State on `facility_ratings` (migration 059): `embassy_synced_at`,
  `embassy_sync_error`, `embassy_sync_attempts`.
- Resend sweeper `backend/src/jobs/feedbackSyncer.js` every 10 minutes
  (`FEEDBACK_SYNC_SWEEP_MS`): rows never synced, changed since the last sync,
  or failed (< 20 attempts). Manual trigger:
  `POST /api/cron/sync-feedback?key=<CRON_SECRET>`.
- Disabled (nothing sent, nothing recorded) while `EMBASSY_API_URL` is empty.

## Testing

`scratchpad/feedback_webhook_e2e.js` (session scratchpad): temp FMS backend +
fake Embassy receiver; covers created / updated events, payload content incl.
pantry orders, failure + retry via the cron endpoint, and the email-link path.
Against the real Embassy dev it needs the receiving endpoint first.
