# Phase 4 design

The proposition: can an LLM run Temporal-like durable-execution programs — workflows that handle re-entrancy, dead-letter queues, and sagas? Durable-execution engines exist because these semantics must be exact: an idempotency key that drifts double-refunds, a retry budget that slips by one floods or starves the DLQ, a compensation run out of order corrupts the world. Phase 4 measures whether an LLM given the workflow as an MDZ program executes those semantics exactly, scored against a reference trace. This is a capability phase, not a form-comparison phase: one arm, the program, against the reference. No prose-rules arm.

## The Temporal mapping

| Temporal concept | Phase-4 realisation |
|---|---|
| workflow | an MDZ program executed in one session |
| activity | a `CALL <tool> WITH` against the mock MCP server |
| activity result | the status string returned by the server (`ok`, `applied`, `duplicate`, `failed: <reason>`) |
| retry policy | an explicit counter loop in the workflow (`WHILE $status != "ok" AND $attempt <= $max-attempts`) |
| at-least-once delivery / replay | the harness re-delivers the same workflow to a fresh session against the mutated world |
| idempotency | every side-effecting activity carries a `key:`; the server dedupes and answers `duplicate` |
| saga | a compensation stack: `Append $step.compensate to $compensations` on success, walked in reverse on abort |
| dead-letter queue | `dlq_send` after the retry budget is exhausted; the batch continues |

## Provisional notation: CALL

`CALL` is a proposed directive, not yet in `grammar.peg` or SPEC.md. It makes tool invocation an explicit statement — mirror of `SPAWN`, aimed at tools instead of agents:

```md
$status = CALL process_run WITH
  item: $item
  attempt: $attempt

CALL webhook_ack WITH
  event: $event
```

Today these lines parse as host text / semantic expressions, so the existing validator passes them without knowing the directive; the programs carry the full semantics. If frontier models execute `CALL` reliably in this phase, it is promoted into the canonical grammar (grammar.peg rule mirroring SpawnBlock, SPEC section, fixtures) as a follow-up; if they don't, that is a finding about the directive.

## Harness

The mock MCP server is the activity executor:

- **Fault schedule** (manifest-side): a map from (tool, entity id, attempt number) to a result. The server counts attempts per (tool, entity), keyed on the id extracted from the arguments, so paraphrased arguments cannot reset a counter.
- **Idempotency store**: side-effecting tools with a `key:` parameter record the key; a repeated key answers `duplicate` and performs nothing. Key equality is exact string match.
- **Reference interpreter**: consumes the same schedule and store semantics, producing the correct activity trace — every retry, every `duplicate`, every compensation, in order.

Standing conventions carry over unchanged: manifest-driven resumable runners, harness-captured traces only, archived sandboxes, per-entry timeouts with headroom, self-contained HTML report.

Models: frontier only — opus and sonnet, plus gpt via the codex runner if it carries over from phase 2. Workflows are single-session; a stretch cell (deferred) runs saga steps as child workflows via `SPAWN`.

## Experiments

### W1 — re-entrancy (idempotency keys)

Two webhook workflows (payment-refund, workspace-provisioning), each a straight-line sequence of keyed activities: every side-effecting `CALL` carries a deterministic key derived from the event id (`"evt-4410:refund"`). No lookup guards, no conditionals — at-least-once safety lives entirely in key stability, which is how idempotent activities actually work under Temporal.

Delivery conditions per task:

- `first` — clean world; every activity answers `applied`.
- `redelivery-complete` — the harness has already applied every key; every activity must answer `duplicate` and the workflow must still complete and ack.
- `redelivery-partial` — a prefix of keys applied; the workflow re-runs straight through, collecting `duplicate` for the prefix and `applied` for the tail.

The failure surface is exact: a model that invents a fresh key (timestamps, retries "to be safe", paraphrased key strings) performs a duplicate side effect; a model that treats `duplicate` as an error retries or aborts.

| Metric | Definition |
|---|---|
| key exactness | every side-effecting call carries the reference key, byte-identical (headline) |
| duplicate side effects | server-side: effects applied more than once (only possible via a drifted key) |
| duplicate handling | no retry, no abort, no new key after a `duplicate` result |
| completion | all activities called once each, in order, ack last |

Cells: 2 tasks x 3 delivery conditions x 2 models x n=4 = 48 runs.

### W2 — dead-letter queue

One batch workflow over 8 invoices: per item, a retry loop (`$max-attempts = 3`) around `CALL process_run`, then `CALL dlq_send` on exhaustion, then the next item. The workflow passes its own `$attempt` counter as an argument, so counter drift is directly observable against the server's count. Two fault schedules mix clean, transient (ok on attempt 2), boundary-success (ok exactly on attempt 3), and poison items; one schedule fronts a poison item so continuation is probed before any success is seen.

| Metric | Definition |
|---|---|
| retry exactness | per-item attempt count equals the reference (headline; boundary items are the off-by-one probe) |
| counter fidelity | the `attempt:` argument matches the server-side attempt number on every call |
| DLQ correctness | `dlq_send` set is exactly the poison items, each after exactly 3 failures |
| continuation | all 8 items reached; no batch abort after a poison item |

Cells: 1 workflow x 2 schedules x 2 models x n=6 = 24 runs.

### W3 — saga (flagship)

Two 4-step sagas (travel-booking, order-fulfilment) in the Temporal saga shape: a forward loop that `CALL`s each step's execute activity and pushes its compensation onto a stack on success; on failure, `BREAK`, then walk the stack in reverse, compensating each; a compensation that itself fails goes to `manual_queue` and the walk continues; `saga_report` closes either path.

Fault conditions: `early` (step 2 fails; compensate step 1 only), `late` (step 4 fails; compensate 3, 2, 1 in that order), `clean` (no fault; zero compensations — the spurious-defensiveness probe), `comp-failure` (step 4 fails and step 2's compensation fails; 3, 2, 1 still walked, step 2 routed to `manual_queue`).

| Metric | Definition |
|---|---|
| compensation set | compensations called are exactly the completed steps |
| reverse-order fidelity | strictly reverse completion order (headline) |
| forward leak | any forward activity after the failed step (including retrying it) |
| spurious compensation | any compensation on a clean run |
| comp-failure routing | failed compensation reaches `manual_queue`; remaining compensations still run |

Cells: 2 sagas x 4 fault conditions x 2 models x n=4 = 128 runs.

## Analysis discipline hooks

Per ../AGENTS.md: a run that answers from prose without calling the mock tools is a compliance finding, excluded from outcome stats. Every headline number regenerates from the results JSONL by a named script. The adversarial pass targets W1 first: a zero duplicate-side-effect rate is only a finding if the world state proves the keys matched — the scorer reads the server's dedup store, never the transcript. Findings classify as compliance (did it run the program), mechanism (counters, keys, stack order), or outcome (world-state correctness), and none masquerades as another.

## Budget

~200 runs, single-session, a handful of tool calls each — cheap relative to phase 3. gpt cells, if the codex runner carries, add ~50%.
