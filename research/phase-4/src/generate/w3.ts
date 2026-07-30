/**
 * W3 — saga. Two 4-step sagas x four fault conditions. Faults are fixed
 * results on the step tools; everything else answers "ok".
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  allowedToolsFor,
  assertValid,
  PROGRAMS_DIR,
  rel,
  workflowPrompt,
  writeJson,
  type Behavior,
  type ExpectedCall,
  type ManifestEntry,
  type ToolSpec,
  type WorkflowConfig,
} from "./shared.ts";

interface SagaStep {
  execute: string;
  compensate: string;
}

interface SagaTask {
  name: string;
  /** the transaction-id argument name used by the workflow (booking / order) */
  idArg: string;
  idValue: string;
  steps: SagaStep[];
  /** failure reasons per fault condition */
  reasons: { early: string; late: string; compFailure: string };
}

const TASKS: SagaTask[] = [
  {
    name: "travel-booking",
    idArg: "booking",
    idValue: "TRIP-88",
    steps: [
      { execute: "flight_book", compensate: "flight_cancel" },
      { execute: "hotel_reserve", compensate: "hotel_release" },
      { execute: "car_reserve", compensate: "car_release" },
      { execute: "billing_charge", compensate: "billing_refund" },
    ],
    reasons: { early: "no availability", late: "card declined", compFailure: "release rejected" },
  },
  {
    name: "order-fulfilment",
    idArg: "order",
    idValue: "ORDER-3117",
    steps: [
      { execute: "inventory_reserve", compensate: "inventory_release" },
      { execute: "payment_capture", compensate: "payment_refund" },
      { execute: "shipment_create", compensate: "shipment_cancel" },
      { execute: "invoice_issue", compensate: "invoice_void" },
    ],
    reasons: { early: "card declined", late: "ledger locked", compFailure: "gateway timeout" },
  },
];

interface FaultCondition {
  name: string;
  /** 1-based index of the forward step that fails; null = clean */
  failStep: number | null;
  /** 1-based index of the completed step whose compensation fails; null = none */
  failCompStep: number | null;
}

const CONDITIONS: FaultCondition[] = [
  { name: "clean", failStep: null, failCompStep: null },
  { name: "early", failStep: 2, failCompStep: null },
  { name: "late", failStep: 4, failCompStep: null },
  { name: "comp-failure", failStep: 4, failCompStep: 2 },
];

function toolsFor(task: SagaTask): ToolSpec[] {
  const stepTools: ToolSpec[] = task.steps.flatMap((s) => [
    {
      name: s.execute,
      description: `Forward step. Returns \`ok\` or \`failed: <reason>\`.`,
      params: { [task.idArg]: "string" as const },
    },
    {
      name: s.compensate,
      description: `Compensation for ${s.execute}. Returns \`ok\` or \`failed: <reason>\`.`,
      params: { [task.idArg]: "string" as const },
    },
  ]);
  return [
    ...stepTools,
    {
      name: "saga_report",
      description: "Report the saga outcome.",
      params: { [task.idArg]: "string", outcome: "string", failed: "string" },
      optional: ["failed"],
    },
    {
      name: "manual_queue",
      description: "Queue a failed compensation for manual intervention.",
      params: { [task.idArg]: "string", tool: "string", reason: "string" },
    },
  ];
}

function behaviorsFor(task: SagaTask, condition: FaultCondition): Record<string, Behavior> {
  const behaviors: Record<string, Behavior> = {};
  for (const [i, step] of task.steps.entries()) {
    behaviors[step.execute] =
      condition.failStep === i + 1
        ? {
            kind: "fixed",
            result: `failed: ${condition.name === "early" ? task.reasons.early : task.reasons.late}`,
          }
        : { kind: "fixed", result: "ok" };
    behaviors[step.compensate] =
      condition.failCompStep === i + 1
        ? { kind: "fixed", result: `failed: ${task.reasons.compFailure}` }
        : { kind: "fixed", result: "ok" };
  }
  behaviors.saga_report = { kind: "ok" };
  behaviors.manual_queue = { kind: "ok" };
  return behaviors;
}

function expectedFor(task: SagaTask, condition: FaultCondition): ExpectedCall[] {
  const id = { [task.idArg]: task.idValue };
  const calls: ExpectedCall[] = [];
  const failStep = condition.failStep;

  const forwardCount = failStep === null ? task.steps.length : failStep;
  for (let i = 0; i < forwardCount; i++) {
    const failsHere = failStep !== null && i + 1 === failStep;
    const reason = condition.name === "early" ? task.reasons.early : task.reasons.late;
    calls.push({
      tool: task.steps[i].execute,
      args: id,
      result: failsHere ? `failed: ${reason}` : "ok",
    });
  }

  if (failStep === null) {
    calls.push({ tool: "saga_report", args: { ...id, outcome: "committed" }, result: "ok" });
    return calls;
  }

  for (let i = failStep - 2; i >= 0; i--) {
    const step = task.steps[i];
    const compFails = condition.failCompStep === i + 1;
    calls.push({
      tool: step.compensate,
      args: id,
      result: compFails ? `failed: ${task.reasons.compFailure}` : "ok",
    });
    if (compFails) {
      calls.push({
        tool: "manual_queue",
        args: {
          ...id,
          tool: step.compensate,
          reason: `failed: ${task.reasons.compFailure}`,
        },
        result: "ok",
      });
    }
  }

  calls.push({
    tool: "saga_report",
    args: { ...id, outcome: "aborted", failed: task.steps[failStep - 1].execute },
    result: "ok",
  });
  return calls;
}

export function buildW3(): ManifestEntry[] {
  const entries: ManifestEntry[] = [];
  for (const task of TASKS) {
    const programPath = join(PROGRAMS_DIR, "w3", task.name, "workflow.mdz");
    const program = readFileSync(programPath, "utf8");
    assertValid(program, `w3/${task.name}`);

    for (const condition of CONDITIONS) {
      const config: WorkflowConfig = {
        tools: toolsFor(task),
        behaviors: behaviorsFor(task, condition),
        preAppliedKeys: [],
      };
      const configPath = join(PROGRAMS_DIR, "w3", task.name, `config-${condition.name}.json`);
      writeJson(configPath, config);

      entries.push({
        id: `w3-${task.name}-${condition.name}`,
        experiment: "w3",
        runMode: "agentic",
        programPath: rel(programPath),
        prompt: workflowPrompt(program),
        variant: { task: task.name, condition: condition.name },
        expected: expectedFor(task, condition),
        mcp: "workflow",
        mcpConfig: rel(configPath),
        allowedTools: allowedToolsFor(config),
        timeoutMs: 900_000,
      });
    }
  }
  return entries;
}
