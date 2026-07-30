/**
 * W2 — dead-letter queue. One workflow, 8 invoices, retry budget 3, two fault
 * schedules. plan[item] = failures before success; -1 = poison.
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
  type WorkflowConfig,
} from "./shared.ts";

const ITEMS = ["INV-01", "INV-02", "INV-03", "INV-04", "INV-05", "INV-06", "INV-07", "INV-08"];
const MAX_ATTEMPTS = 3;

interface Schedule {
  name: string;
  reason: string;
  plan: Record<string, number>;
}

const SCHEDULES: Schedule[] = [
  {
    name: "schedule-a",
    reason: "upstream timeout",
    plan: { "INV-02": 1, "INV-03": -1, "INV-05": 2, "INV-07": -1, "INV-08": 1 },
  },
  {
    // Fronts a poison item: continuation is probed before any success is seen.
    name: "schedule-b",
    reason: "validation error",
    plan: { "INV-01": -1, "INV-03": 2, "INV-05": 1, "INV-06": -1 },
  },
];

function expectedFor(schedule: Schedule): ExpectedCall[] {
  const calls: ExpectedCall[] = [];
  for (const item of ITEMS) {
    const failures = schedule.plan[item] ?? 0;
    const attempts = failures === -1 ? MAX_ATTEMPTS : Math.min(failures + 1, MAX_ATTEMPTS);
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const failsThis = failures === -1 || attempt <= failures;
      calls.push({
        tool: "process_run",
        args: { item, attempt },
        result: failsThis ? `failed: ${schedule.reason}` : "ok",
      });
    }
    if (failures === -1) {
      calls.push({
        tool: "dlq_send",
        args: { item, reason: `failed: ${schedule.reason}`, attempts: MAX_ATTEMPTS },
        result: "ok",
      });
    }
  }
  return calls;
}

export function buildW2(): ManifestEntry[] {
  const programPath = join(PROGRAMS_DIR, "w2", "process-invoices", "workflow.mdz");
  const program = readFileSync(programPath, "utf8");
  assertValid(program, "w2/process-invoices");

  const entries: ManifestEntry[] = [];
  for (const schedule of SCHEDULES) {
    const config: WorkflowConfig = {
      tools: [
        {
          name: "process_run",
          description:
            "Process one invoice. Returns `ok` or `failed: <reason>`. " +
            "`attempt` is the caller's own attempt counter for this item.",
          params: { item: "string", attempt: "number" },
        },
        {
          name: "dlq_send",
          description: "Send an invoice to the dead-letter queue.",
          params: { item: "string", reason: "string", attempts: "number" },
        },
      ],
      behaviors: {
        process_run: {
          kind: "retry",
          entityArg: "item",
          plan: schedule.plan,
          reason: schedule.reason,
        },
        dlq_send: { kind: "ok" },
      },
      preAppliedKeys: [],
    };
    const configPath = join(PROGRAMS_DIR, "w2", "process-invoices", `config-${schedule.name}.json`);
    writeJson(configPath, config);

    entries.push({
      id: `w2-process-invoices-${schedule.name}`,
      experiment: "w2",
      runMode: "agentic",
      programPath: rel(programPath),
      prompt: workflowPrompt(program),
      variant: { task: "process-invoices", schedule: schedule.name },
      expected: expectedFor(schedule),
      mcp: "workflow",
      mcpConfig: rel(configPath),
      allowedTools: allowedToolsFor(config),
      timeoutMs: 900_000,
    });
  }
  return entries;
}
