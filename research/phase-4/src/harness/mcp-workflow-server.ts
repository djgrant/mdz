/**
 * Mock stdio MCP server: the phase-4 "workflow" activity executor.
 *
 * Tool set and behaviour are loaded from the JSON file named by env WF_CONFIG
 * (contract: WorkflowConfig in ../generate/shared.ts). Behaviours:
 *   - keyed:  idempotency-keyed side effect. First call per `key` answers
 *             "applied" and records the key; a repeat answers "duplicate" and
 *             performs nothing. Keys in `preAppliedKeys` are pre-recorded.
 *   - ok:     always "ok".
 *   - fixed:  a fixed status string (fault injection for saga steps).
 *   - retry:  per-entity fault plan: plan[entity] = failures before success,
 *             -1 = poison. The server counts attempts per (tool, entity)
 *             itself, keyed on the entity argument — a paraphrased call
 *             cannot reset the counter.
 *
 * Every call is appended as one JSON line to env WF_LOG:
 *   { ts, tool, args, result, serverAttempt? }
 * serverAttempt is the server-side attempt number for retry-kind tools; the
 * scorer compares it against the model-supplied `attempt` argument.
 *
 * Transport: newline-delimited JSON-RPC 2.0 over stdin/stdout, mirroring
 * phase-3's mcp-ops-server.ts. No npm deps.
 */

import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

import type { Behavior, ToolSpec, WorkflowConfig } from "../generate/shared.ts";

const PROTOCOL_VERSION = "2024-11-05";
const WF_LOG = process.env.WF_LOG ?? "";
const WF_CONFIG = process.env.WF_CONFIG ?? "";

const config: WorkflowConfig = loadConfig();
const appliedKeys = new Set<string>(config.preAppliedKeys);
const attemptCounts = new Map<string, number>();

function loadConfig(): WorkflowConfig {
  try {
    return JSON.parse(readFileSync(WF_CONFIG, "utf8")) as WorkflowConfig;
  } catch {
    return { tools: [], behaviors: {}, preAppliedKeys: [] };
  }
}

function logCall(entry: Record<string, unknown>): void {
  if (!WF_LOG) return;
  try {
    appendFileSync(WF_LOG, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n");
  } catch {
    /* logging must never crash the server */
  }
}

// ---------------------------------------------------------------------------
// Behaviour execution
// ---------------------------------------------------------------------------

function execute(tool: string, args: Record<string, unknown>): string {
  const behavior: Behavior | undefined = config.behaviors[tool];
  if (!behavior) return "ok";

  switch (behavior.kind) {
    case "ok":
      return "ok";
    case "fixed":
      return behavior.result;
    case "keyed": {
      const key = typeof args.key === "string" ? args.key : "";
      if (!key) return "failed: missing idempotency key";
      if (appliedKeys.has(key)) return "duplicate";
      appliedKeys.add(key);
      return "applied";
    }
    case "retry": {
      const entity = String(args[behavior.entityArg] ?? "");
      const counterKey = `${tool}:${entity}`;
      const attempt = (attemptCounts.get(counterKey) ?? 0) + 1;
      attemptCounts.set(counterKey, attempt);
      const failures = behavior.plan[entity] ?? 0;
      if (failures === -1 || attempt <= failures) return `failed: ${behavior.reason}`;
      return "ok";
    }
  }
}

function serverAttempt(tool: string, args: Record<string, unknown>): number | undefined {
  const behavior = config.behaviors[tool];
  if (behavior?.kind !== "retry") return undefined;
  const entity = String(args[behavior.entityArg] ?? "");
  return attemptCounts.get(`${tool}:${entity}`);
}

// ---------------------------------------------------------------------------
// Tool schemas from the config
// ---------------------------------------------------------------------------

function toSchema(spec: ToolSpec): Record<string, unknown> {
  const optional = new Set(spec.optional ?? []);
  return {
    name: spec.name,
    description: spec.description,
    inputSchema: {
      type: "object",
      properties: Object.fromEntries(
        Object.entries(spec.params).map(([name, type]) => [name, { type }]),
      ),
      required: Object.keys(spec.params).filter((p) => !optional.has(p)),
    },
  };
}

function callTool(name: string, args: Record<string, unknown>): {
  content: { type: "text"; text: string }[];
} {
  if (!config.tools.some((t) => t.name === name)) {
    throw new Error(`unknown tool: ${name}`);
  }
  const result = execute(name, args);
  logCall({ tool: name, args, result, serverAttempt: serverAttempt(name, args) });
  return { content: [{ type: "text", text: result }] };
}

// ---------------------------------------------------------------------------
// JSON-RPC plumbing (mirrors mcp-ops-server.ts)
// ---------------------------------------------------------------------------

interface RpcMessage {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
}

function send(msg: RpcMessage): void {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function handle(msg: RpcMessage): void {
  const { method, id } = msg;
  if (id === undefined) return; // notification

  switch (method) {
    case "initialize":
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "workflow", version: "0.1.0" },
        },
      });
      return;
    case "tools/list":
      send({ jsonrpc: "2.0", id, result: { tools: config.tools.map(toSchema) } });
      return;
    case "tools/call": {
      const params = msg.params ?? {};
      const toolName = String(params.name ?? "");
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      try {
        send({ jsonrpc: "2.0", id, result: callTool(toolName, args) });
      } catch (e) {
        send({ jsonrpc: "2.0", id, error: { code: -32602, message: (e as Error).message } });
      }
      return;
    }
    case "ping":
      send({ jsonrpc: "2.0", id, result: {} });
      return;
    default:
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } });
  }
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: RpcMessage;
  try {
    msg = JSON.parse(trimmed) as RpcMessage;
  } catch {
    return;
  }
  handle(msg);
});
