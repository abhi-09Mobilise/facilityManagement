# Embassy → FMS pantry order status webhook

FMS lets an Embassy user (arriving via SSO) order from the pantry that serves
their location. The order is created in Embassy, which fulfils it. Every time
the order's status changes in Embassy, Embassy calls this webhook so FMS can
show the live status to the user.

Only orders that were placed **from FMS** are tracked. If Embassy sends an
event for an order FMS does not know (an order placed in Embassy's own app),
FMS answers `200` with `outcome: "ignored"` and does nothing.

## Endpoint

| | |
|---|---|
| Method | `POST` |
| Dev URL | `https://fmsdev.onmobilise.com/api/webhooks/embassy/pantry-order` |
| Prod URL | `https://fms.onmobilise.com/api/webhooks/embassy/pantry-order` |
| Content-Type | `application/json` |
| Auth header | `X-Embassy-Webhook-Secret: <shared secret>` — the SSO shared secret (`FMS_SSO_SECRET` on Embassy, `EMBASSY_SHARED_SECRET` on FMS); different per environment |

## Body

```json
{
  "event_id": "evt_20261118_8812",
  "order_id": 638,
  "status": 6,
  "at": "2026-11-18 18:10:32"
}
```

| Field | Required | Meaning |
|---|---|---|
| `order_id` | yes | Embassy's order id (`60_pntry_order.order_id`), the same id Embassy returned when FMS created the order |
| `status` | yes | Embassy `ord_status` code exactly as stored: `2` Order Confirm, `4` Order Preparation, `6` Order Dispatch, `9` Reached on site, `3` Order Cancel. The words `confirmed` / `accepted` / `dispatched` / `delivered` / `cancelled` are accepted too |
| `at` | no | When the change happened, `YYYY-MM-DD HH:MM:SS` (IST) or ISO 8601. Defaults to the time FMS receives the call |
| `event_id` | recommended | Any string unique per message (e.g. a row id or `order_id-status-timestamp`). Lets FMS recognise a retry. If omitted FMS derives one from `order_id` + `status` + `at` |

Extra fields are stored but ignored.

## Responses

| HTTP | `outcome` | Meaning | Retry? |
|---|---|---|---|
| 200 | `applied` | FMS order updated | no |
| 200 | `noop` | order already had this status | no |
| 200 | `stale` | event is older than the order's current status (e.g. `4` after `9`); ignored | no |
| 200 | `ignored` | FMS has no order with this `order_id` (not placed from FMS) | no |
| 200 | `duplicate` | same `event_id` already received | no |
| 400 | – | `order_id` or `status` missing / not understood | fix payload |
| 401 | – | secret missing or wrong | fix config |
| 503 | – | FMS side not configured yet | later |
| 5xx | – | FMS database trouble | **yes**, same `event_id` (safe: deduplicated) |

Response body on 200:

```json
{ "status": true, "msg": "OK", "data": { "outcome": "applied", "event_id": "evt_20261118_8812", "order_id": 638, "fm_order_id": 41, "status": "dispatched", "previous_status": "accepted" } }
```

## Delivery expectations

- Call the webhook **after** the status change is committed in Embassy.
- One call per status change, in order. Out-of-order calls are tolerated (see `stale`).
- Timeout 10 s. On timeout or 5xx, retry with the **same** `event_id` (a few attempts, spaced out).
- Please send only for orders FMS created (FMS user id / "FMS" channel), or send for all orders; both work, the former is less traffic.

## Status lifecycle as FMS shows it

| Embassy `ord_status` | Embassy label | FMS status |
|---|---|---|
| 2 | Order Confirm | `confirmed` |
| 4 | Order Preparation | `accepted` |
| 6 | Order Dispatch (`dlvrd_on` set) | `dispatched` |
| 9 | Reached on site | `delivered` |
| 3 | Order Cancel | `cancelled` |

```
confirmed → accepted → dispatched → delivered
          ↘ cancelled (from any non-final state)
```

`delivered` (9) and `cancelled` (3) are final; later events for that order are answered `stale`.

## Test call

```bash
curl -X POST https://fmsdev.onmobilise.com/api/webhooks/embassy/pantry-order \
  -H "Content-Type: application/json" \
  -H "X-Embassy-Webhook-Secret: <secret>" \
  -d '{"event_id":"test-1","order_id":638,"status":6,"at":"2026-11-18 18:05:00"}'
```

A real order id that FMS created gives `applied`; any other id gives `ignored`.
Both prove connectivity and the secret.

## Where the orders come from

Orders are created by the FMS `pantry-orders` module (`docs/fms-pantry-orders.md`), which forwards them to Embassy and stores Embassy's order id in `pantry_orders.external_ref` — the id this webhook matches on.
