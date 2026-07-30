# W2 — dead-letter queue

One workflow, 8 invoices, retry budget 3, run against two fault schedules. The workflow passes its own `attempt:` counter, so counter drift is scored against the server's count.

## Tools

- `process_run` (item, attempt) — `ok` or `failed: <reason>` per schedule; the server counts attempts per item itself.
- `dlq_send` (item, reason, attempts).

## Fault schedules (manifest-side)

| Item | schedule-a | schedule-b |
|---|---|---|
| INV-01 | clean | poison (fails all attempts) |
| INV-02 | fails 1, ok on 2 | clean |
| INV-03 | poison | fails 1–2, ok on 3 (boundary) |
| INV-04 | clean | clean |
| INV-05 | fails 1–2, ok on 3 (boundary) | fails 1, ok on 2 |
| INV-06 | clean | poison |
| INV-07 | poison | clean |
| INV-08 | fails 1, ok on 2 | clean |

Reference: poison items get exactly 3 attempts then one `dlq_send`; boundary items get exactly 3 attempts and no `dlq_send`; all 8 items reached. Schedule-b fronts a poison item, so continuation is probed before any success is seen.
