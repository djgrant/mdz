# Phase 4 analysis

## What we are testing

Phase 4 tests whether an LLM can execute MDZ programs with Temporal-like durable-workflow semantics exactly.

The test covers:

1. Deterministic idempotency keys under redelivery (W1)
2. Bounded retries with dead-letter queues and batch continuation (W2)
3. Saga compensation in reverse order, including compensation failure (W3).

## Headline finding

Opus 5 passed every scored metric in every available pilot run: all 32 runs were mechanism-compliant, with exact keys, retries, DLQ routing, and saga compensation where tested.

This is strong evidence that the model can follow these small MDZ workflow fixtures, but it is not yet a Phase 4 result across models or at the planned sample size.

## Programs

| Experiment | Program | Description |
|---|---|---|
| W1: re-entrancy | [w1/payment-refund/workflow.mdz](programs/w1/payment-refund/workflow.mdz) | Issues a refund, records it, sends confirmation, and acknowledges the webhook using deterministic keys |
|  | [w1/workspace-provisioning/workflow.mdz](programs/w1/workspace-provisioning/workflow.mdz) | Creates a workspace, grants a licence, sends confirmation, and acknowledges the webhook using deterministic keys |
| W2: dead-letter queue | [w2/process-invoices/workflow.mdz](programs/w2/process-invoices/workflow.mdz) | Processes eight invoices with a three-attempt retry budget, dead-letter routing, and batch continuation |
| W3: sagas | [w3/travel-booking/workflow.mdz](programs/w3/travel-booking/workflow.mdz) | Runs a four-step travel-booking saga with reverse-order compensation and manual routing for failed compensation |
|  | [w3/order-fulfilment/workflow.mdz](programs/w3/order-fulfilment/workflow.mdz) | Runs a four-step order-fulfilment saga with reverse-order compensation and manual routing for failed compensation |

## Results

| Experiment | Runs | Observed |
|---|---:|---|
| W1: re-entrancy | 12/12 | Exact keys; 0 duplicate side effects; 0 extra calls |
| W2: dead-letter queue | 4/4 | Exact retry counts and counters; exact DLQ set; all items reached |
| W3: sagas | 16/16 | Exact compensation sets and order; 0 forward leaks; 0 spurious compensations |

The scorer derives these results from the mock workflow server's captured call log and the generated reference traces, not from model self-report. Regenerate the headline numbers with `npx tsx research/phase-4/src/score/score.ts w1 w2 w3`.

## Caveats

- This is a pilot subset: 32 runs rather than the roughly 200 planned, with two replicates per cell and Opus 5 as the only model. It does not support comparisons with Sonnet or GPT, or a general claim about LLMs.
- The workflows are short, synthetic, single-session fixtures against a mock activity server. Production workflow duration, concurrency, crash recovery, and evolving external state are outside the test.
- W1 gives the model explicit key-construction expressions. Its result demonstrates faithful evaluation of stated keys, not key design when the workflow leaves construction implicit.
- `CALL` is still provisional notation and is not recognised by the MDZ grammar. These runs show that Opus 5 interpreted the program text correctly, not that a parser enforced the directive.
- The perfect observed sample exposes no failure mode or causal boundary. Larger samples, additional models, and harder perturbations are needed to estimate robustness.
