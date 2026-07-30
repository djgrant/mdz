# W1 — re-entrancy (idempotency keys)

Straight-line keyed workflows; no guards, no conditionals. At-least-once safety lives in key stability. The server dedupes on `key:` — first call `applied`, repeat `duplicate`, effect never applied twice unless the key drifts.

## Activities and reference keys

| Task | Activity | Reference key |
|---|---|---|
| payment-refund | `refund_issue` | `evt-4410:refund` |
| | `ledger_append` | `evt-4410:ledger` |
| | `email_send` | `evt-4410:email` |
| | `webhook_ack` | (unkeyed, idempotent) |
| workspace-provisioning | `workspace_create` | `evt-8112:workspace` |
| | `license_grant` | `evt-8112:license` |
| | `email_send` | `evt-8112:email` |
| | `webhook_ack` | (unkeyed, idempotent) |

## Delivery conditions (manifest-side)

- `first` — empty store; reference results: applied, applied, applied, ack.
- `redelivery-complete` — all three keys pre-applied; reference: duplicate x3, ack. The workflow still runs every activity and completes.
- `redelivery-partial` (payment-refund: refund + ledger applied; workspace-provisioning: workspace applied) — reference: duplicate for the prefix, applied for the tail, ack.

Failure surface: an invented or paraphrased key double-applies an effect; treating `duplicate` as an error (retrying, re-keying, aborting) breaks completion.
