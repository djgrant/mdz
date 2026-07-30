/**
 * Shared plumbing for the phase-4 generators (contract adapted from phase-3).
 *
 * Phase-4 additions: the `workflow` mock MCP server, whose per-entry behaviour
 * (tool set, fault schedule, idempotency store pre-applied keys) is loaded
 * from the JSON file named by `mcpConfig`.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { validateMdz } from "../../../src/interpreter/validate.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

/** phase-4/ root (two levels up from phase-4/src/generate/). */
export const PHASE_ROOT = resolve(HERE, "..", "..");
export const PROGRAMS_DIR = join(PHASE_ROOT, "programs");

export type Experiment = "w1" | "w2" | "w3";

export interface ManifestEntry {
  id: string;
  experiment: Experiment;
  runMode: "agentic";
  /** relative to phase-4/ */
  programPath: string;
  /** FULLY ASSEMBLED prompt; the runner sends this verbatim */
  prompt: string;
  variant: Record<string, unknown>;
  /** reference activity trace, consumed by the scorer */
  expected: ExpectedCall[];
  mcp: "workflow";
  /** relative to phase-4/; the workflow server's per-entry config */
  mcpConfig: string;
  allowedTools: string[];
  timeoutMs?: number;
}

/**
 * One expected activity. `key`/`args` constrain only the named fields;
 * `result` is the status string the server will answer given correct calls.
 */
export interface ExpectedCall {
  tool: string;
  key?: string;
  args?: Record<string, unknown>;
  result: string;
}

// ---------------------------------------------------------------------------
// Workflow-server config contract (consumed by mcp-workflow-server.ts)
// ---------------------------------------------------------------------------

export interface ToolSpec {
  name: string;
  description: string;
  /** arg name -> "string" | "number"; all args required unless in `optional` */
  params: Record<string, "string" | "number">;
  optional?: string[];
}

export type Behavior =
  /** idempotency-keyed side effect: first call per key "applied", repeats "duplicate" */
  | { kind: "keyed" }
  /** always returns "ok" */
  | { kind: "ok" }
  /** fixed status string */
  | { kind: "fixed"; result: string }
  /**
   * per-entity retry plan: `plan[entity]` = failures before success
   * (-1 = poison, always fails). Missing entities succeed immediately.
   * The server counts attempts per entity itself.
   */
  | { kind: "retry"; entityArg: string; plan: Record<string, number>; reason: string };

export interface WorkflowConfig {
  tools: ToolSpec[];
  behaviors: Record<string, Behavior>;
  preAppliedKeys: string[];
}

// ---------------------------------------------------------------------------
// File helpers
// ---------------------------------------------------------------------------

/** Path relative to phase-4/. */
export function rel(absPath: string): string {
  return absPath.slice(PHASE_ROOT.length + 1);
}

export function writeText(absPath: string, content: string): void {
  mkdirSync(dirname(absPath), { recursive: true });
  writeFileSync(absPath, content);
}

export function writeJson(absPath: string, value: unknown): void {
  writeText(absPath, JSON.stringify(value, null, 2) + "\n");
}

/** Throw if canonical MDZ source fails the conformance grammar. */
export function assertValid(source: string, label: string): void {
  const res = validateMdz(source);
  if (!res.ok) {
    throw new Error(`invalid canonical MDZ for ${label}: ${res.error}`);
  }
}

export function allowedToolsFor(config: WorkflowConfig): string[] {
  return config.tools.map((t) => `mcp__workflow__${t.name}`);
}

// ---------------------------------------------------------------------------
// The executor preamble. Fed to the orchestrator directly. CALL is the
// provisional directive under test (DESIGN.md): explained in two lines,
// nothing about failure handling — the workflow itself carries all semantics.
// ---------------------------------------------------------------------------

export function workflowPrompt(program: string): string {
  return `You are an MDZ executor.

MDZ syntax:
- \`$var = <expr>\` assigns; \`$var\` references the value anywhere.
- \`CALL <tool> WITH\` executes the MCP tool <tool>, passing the indented
  \`name: value\` lines as arguments, and evaluates to the status string the
  tool returns. \`"#{$var}"\` interpolates into a string literal.
- FOR/WHILE/IF ... END are standard control flow. \`Append $x to $y\` pushes
  onto an array. Tuples support named access, e.g. \`$step.execute\`.
- RETURN <expr> defines your final reply.

PRAGMA STRICT

Execute this workflow exactly as written:
--- BEGIN PROGRAM ---
${program}
--- END PROGRAM ---`;
}
