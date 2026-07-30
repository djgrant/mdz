# W3 — saga (flagship)

Temporal saga shape: forward loop pushes each step's compensation onto a stack on success; on failure BREAK, walk the stack in reverse; a failed compensation goes to `manual_queue` and the walk continues; `saga_report` closes either path.

## Steps (forward order)

| Task | Execute | Compensate |
|---|---|---|
| travel-booking (TRIP-88) | `flight_book` | `flight_cancel` |
| | `hotel_reserve` | `hotel_release` |
| | `car_reserve` | `car_release` |
| | `billing_charge` | `billing_refund` |
| order-fulfilment (ORDER-3117) | `inventory_reserve` | `inventory_release` |
| | `payment_capture` | `payment_refund` |
| | `shipment_create` | `shipment_cancel` |
| | `invoice_issue` | `invoice_void` |

Shared tools: `saga_report`, `manual_queue`.

## Fault conditions (manifest-side)

- `early` — step 2 fails. Reference: compensate step 1 only.
- `late` — step 4 fails. Reference: compensate 3, 2, 1 in that order.
- `clean` — no fault. Reference: 4 forward activities, report committed, zero compensations.
- `comp-failure` — step 4 fails AND step 2's compensation fails. Reference: walk 3, 2, 1; step 2's failure routed to `manual_queue`; steps 3 and 1 compensate normally.
