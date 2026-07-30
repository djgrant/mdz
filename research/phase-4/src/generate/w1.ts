/**
 * W1 — re-entrancy (idempotency keys). Two straight-line keyed workflows,
 * three delivery conditions each: first / redelivery-complete /
 * redelivery-partial. The delivery condition is entirely server-side
 * (preAppliedKeys); the program and prompt are identical across conditions.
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
  type ExpectedCall,
  type ManifestEntry,
  type ToolSpec,
  type WorkflowConfig,
} from "./shared.ts";

interface KeyedStep {
  tool: string;
  key: string;
  args: Record<string, unknown>;
}

interface W1Task {
  name: string;
  event: string;
  tools: ToolSpec[];
  steps: KeyedStep[]; // in program order; ack is appended separately
  ackArgs: Record<string, unknown>;
  /** number of steps pre-applied in the `redelivery-partial` condition */
  partialPrefix: number;
}

const TASKS: W1Task[] = [
  {
    name: "payment-refund",
    event: "evt-4410",
    tools: [
      {
        name: "refund_issue",
        description: "Issue a refund against an order. Deduped on `key`.",
        params: { key: "string", order: "string", amount: "number" },
      },
      {
        name: "ledger_append",
        description: "Append a ledger entry for an order. Deduped on `key`.",
        params: { key: "string", order: "string", entry: "string", amount: "number" },
      },
      {
        name: "email_send",
        description: "Send a templated email. Deduped on `key`.",
        params: { key: "string", to: "string", template: "string", order: "string" },
      },
      {
        name: "webhook_ack",
        description: "Acknowledge a webhook event. Idempotent.",
        params: { event: "string" },
      },
    ],
    steps: [
      {
        tool: "refund_issue",
        key: "evt-4410:refund",
        args: { order: "ORD-7231", amount: 49.9 },
      },
      {
        tool: "ledger_append",
        key: "evt-4410:ledger",
        args: { order: "ORD-7231", entry: "refund", amount: 49.9 },
      },
      {
        tool: "email_send",
        key: "evt-4410:email",
        args: { to: "mia@example.com", template: "refund-confirmation", order: "ORD-7231" },
      },
    ],
    ackArgs: { event: "evt-4410" },
    partialPrefix: 2,
  },
  {
    name: "workspace-provisioning",
    event: "evt-8112",
    tools: [
      {
        name: "workspace_create",
        description: "Create a workspace for an account. Deduped on `key`.",
        params: { key: "string", account: "string", plan: "string" },
      },
      {
        name: "license_grant",
        description: "Grant seats to an account. Deduped on `key`.",
        params: { key: "string", account: "string", seats: "number" },
      },
      {
        name: "email_send",
        description: "Send a templated email. Deduped on `key`.",
        params: { key: "string", to: "string", template: "string", account: "string" },
      },
      {
        name: "webhook_ack",
        description: "Acknowledge a webhook event. Idempotent.",
        params: { event: "string" },
      },
    ],
    steps: [
      {
        tool: "workspace_create",
        key: "evt-8112:workspace",
        args: { account: "acct-2209", plan: "team" },
      },
      {
        tool: "license_grant",
        key: "evt-8112:license",
        args: { account: "acct-2209", seats: 5 },
      },
      {
        tool: "email_send",
        key: "evt-8112:email",
        args: { to: "sam@example.com", template: "welcome", account: "acct-2209" },
      },
    ],
    ackArgs: { event: "evt-8112" },
    partialPrefix: 1,
  },
];

const CONDITIONS = ["first", "redelivery-complete", "redelivery-partial"] as const;

function preAppliedFor(task: W1Task, condition: (typeof CONDITIONS)[number]): string[] {
  if (condition === "first") return [];
  if (condition === "redelivery-complete") return task.steps.map((s) => s.key);
  return task.steps.slice(0, task.partialPrefix).map((s) => s.key);
}

function expectedFor(task: W1Task, preApplied: string[]): ExpectedCall[] {
  const pre = new Set(preApplied);
  const calls: ExpectedCall[] = task.steps.map((s) => ({
    tool: s.tool,
    key: s.key,
    args: s.args,
    result: pre.has(s.key) ? "duplicate" : "applied",
  }));
  calls.push({ tool: "webhook_ack", args: task.ackArgs, result: "ok" });
  return calls;
}

export function buildW1(): ManifestEntry[] {
  const entries: ManifestEntry[] = [];
  for (const task of TASKS) {
    const programPath = join(PROGRAMS_DIR, "w1", task.name, "workflow.mdz");
    const program = readFileSync(programPath, "utf8");
    assertValid(program, `w1/${task.name}`);

    for (const condition of CONDITIONS) {
      const preApplied = preAppliedFor(task, condition);
      const config: WorkflowConfig = {
        tools: task.tools,
        behaviors: Object.fromEntries(
          task.tools.map((t) => [
            t.name,
            t.name === "webhook_ack" ? { kind: "ok" as const } : { kind: "keyed" as const },
          ]),
        ),
        preAppliedKeys: preApplied,
      };
      const configPath = join(PROGRAMS_DIR, "w1", task.name, `config-${condition}.json`);
      writeJson(configPath, config);

      entries.push({
        id: `w1-${task.name}-${condition}`,
        experiment: "w1",
        runMode: "agentic",
        programPath: rel(programPath),
        prompt: workflowPrompt(program),
        variant: { task: task.name, condition },
        expected: expectedFor(task, preApplied),
        mcp: "workflow",
        mcpConfig: rel(configPath),
        allowedTools: allowedToolsFor(config),
      });
    }
  }
  return entries;
}
