/**
 * Phase-4 model-execution harness (adapted from phase-3/src/harness/run.ts,
 * agentic-only, single mock server: the `workflow` activity executor).
 *
 * Usage:
 *   npx tsx phase-4/src/harness/run.ts --exp w1 \
 *       --models opus-5 --n 2 --max-calls 50 [--only <id-substring>] [--dry-run]
 *
 * Reads phase-4/programs/<exp>/manifest.json, runs each entry with each model
 * n times, APPENDS one JSONL record per run to phase-4/results/<exp>.jsonl.
 * No scoring here. Resumable by record id (id + model + run index); errored
 * records are superseded by re-runs.
 */

import { spawn } from "node:child_process";
import { appendFile, copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  collectDoneIds,
  findTranscript,
  loadManifest,
  parseTranscript,
  readCallLog,
  type ManifestEntry,
  type Spawn,
  type ToolCall,
} from "./transcript.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const PHASE_ROOT = resolve(HERE, "..", "..");
const WF_SERVER_PATH = join(HERE, "mcp-workflow-server.ts");

const AGENTIC_TIMEOUT_MS = 600 * 1000;

// ---------------------------------------------------------------------------
// Models. Frontier aliases only; opus-5 is the phase default.
// ---------------------------------------------------------------------------

const MODEL_ALIASES: Record<string, string> = {
  "opus-5": "claude-opus-5",
  "sonnet-5": "claude-sonnet-5",
  opus: "opus",
  sonnet: "sonnet",
};

function resolveModel(name: string): { name: string; cliModel: string } {
  const cliModel = MODEL_ALIASES[name];
  if (!cliModel) throw new Error(`unknown model: ${name}`);
  return { name, cliModel };
}

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------

interface Args {
  exp: string;
  models: string[];
  n: number;
  maxCalls: number;
  only: string | null;
  dryRun: boolean;
}

function parseArgs(argv: string[]): Args {
  const map = new Map<string, string>();
  const flags = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) flags.add(key);
    else {
      map.set(key, next);
      i++;
    }
  }
  const exp = map.get("exp");
  const models = map.get("models");
  if (!exp) throw new Error("--exp is required");
  if (!models) throw new Error("--models is required (comma-separated)");
  return {
    exp,
    models: models.split(",").map((s) => s.trim()).filter(Boolean),
    n: map.has("n") ? parseInt(map.get("n")!, 10) : 2,
    maxCalls: map.has("max-calls") ? parseInt(map.get("max-calls")!, 10) : Infinity,
    only: map.get("only") ?? null,
    dryRun: flags.has("dry-run"),
  };
}

// ---------------------------------------------------------------------------
// Result record
// ---------------------------------------------------------------------------

interface ResultRecord {
  id: string;
  experiment: string;
  runMode: "agentic";
  programPath: string;
  variant: Record<string, unknown>;
  model: string;
  promptTokens: number;
  completionTokens: number;
  costUsd: number | null;
  startedAt: string;
  durationMs: number;
  rawOutput: string;
  transcriptPath: string | null;
  spawns: Spawn[];
  toolCalls: ToolCall[];
  /** the workflow server's call log — the scorer's primary evidence */
  wfLog: Record<string, unknown>[];
  error: string | null;
}

// ---------------------------------------------------------------------------
// Process plumbing
// ---------------------------------------------------------------------------

interface SpawnOutcome {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError: string | null;
}

function spawnProcess(
  command: string,
  args: string[],
  input: string,
  timeoutMs: number,
  cwd: string,
  env?: NodeJS.ProcessEnv,
): Promise<SpawnOutcome> {
  return new Promise((resolvePromise) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({ code: null, stdout, stderr, timedOut, spawnError: err.message });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr, timedOut, spawnError: null });
    });
    child.stdin.write(input);
    child.stdin.end();
  });
}

// ---------------------------------------------------------------------------
// Claude json envelope
// ---------------------------------------------------------------------------

interface Envelope {
  resultText: string;
  sessionId: string | null;
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
  subtype: unknown;
  isError: boolean;
}

function parseEnvelope(stdout: string): Envelope | null {
  const start = stdout.indexOf("{");
  if (start === -1) return null;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(stdout.slice(start)) as Record<string, unknown>;
  } catch {
    return null;
  }
  const usage = (obj.usage ?? {}) as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  return {
    resultText: typeof obj.result === "string" ? obj.result : "",
    sessionId: typeof obj.session_id === "string" ? obj.session_id : null,
    inputTokens:
      num(usage.input_tokens) +
      num(usage.cache_read_input_tokens) +
      num(usage.cache_creation_input_tokens),
    outputTokens: num(usage.output_tokens),
    costUsd: typeof obj.total_cost_usd === "number" ? obj.total_cost_usd : null,
    subtype: obj.subtype,
    isError: obj.is_error === true,
  };
}

function truncate(s: string, n = 400): string {
  return s.length > n ? s.slice(0, n) + "…" : s;
}

// ---------------------------------------------------------------------------
// One agentic run
// ---------------------------------------------------------------------------

async function runOne(
  entry: ManifestEntry,
  cliModel: string,
  recordId: string,
): Promise<Omit<ResultRecord, "id" | "experiment" | "runMode" | "programPath" | "variant" | "model" | "startedAt">> {
  const started = Date.now();
  const sandbox = await mkdtemp(join(tmpdir(), "mdz-p4-"));
  const wfLogPath = join(sandbox, ".wf-log.jsonl");
  const configPath = join(PHASE_ROOT, entry.mcpConfig);

  try {
    const mcpConfigPath = join(sandbox, ".mcp-config.json");
    await writeFile(
      mcpConfigPath,
      JSON.stringify(
        {
          mcpServers: {
            workflow: {
              command: "npx",
              args: ["tsx", WF_SERVER_PATH],
              env: { WF_LOG: wfLogPath, WF_CONFIG: configPath },
            },
          },
        },
        null,
        2,
      ),
    );

    const args = [
      "-p",
      "--output-format",
      "json",
      "--model",
      cliModel,
      "--mcp-config",
      mcpConfigPath,
      "--strict-mcp-config",
      "--allowedTools",
      ...entry.allowedTools,
    ];

    const timeoutMs = entry.timeoutMs ?? AGENTIC_TIMEOUT_MS;
    const out = await spawnProcess("claude", args, entry.prompt, timeoutMs, sandbox);

    let error: string | null = null;
    let rawOutput = "";
    let promptTokens = 0;
    let completionTokens = 0;
    let costUsd: number | null = null;
    let transcriptPath: string | null = null;
    let spawns: Spawn[] = [];
    let toolCalls: ToolCall[] = [];

    if (out.spawnError) error = `spawn error: ${out.spawnError}`;
    else if (out.timedOut) error = `timeout after ${timeoutMs}ms`;
    else {
      const envelope = parseEnvelope(out.stdout);
      if (!envelope) {
        rawOutput = out.stdout;
        error =
          out.code !== 0
            ? `claude exit ${out.code}: ${truncate(out.stderr)}`
            : `unparseable claude json envelope: ${truncate(out.stdout)}`;
      } else {
        rawOutput = envelope.resultText;
        promptTokens = envelope.inputTokens;
        completionTokens = envelope.outputTokens;
        costUsd = envelope.costUsd;
        if (envelope.isError) error = `claude reported error (subtype=${envelope.subtype})`;
        if (envelope.sessionId) {
          const src = findTranscript(sandbox, envelope.sessionId);
          if (src) {
            const destDir = join(PHASE_ROOT, "results", "transcripts");
            await mkdir(destDir, { recursive: true });
            transcriptPath = join(destDir, `${recordId}.jsonl`);
            await copyFile(src, transcriptPath);
            const parsed = parseTranscript(readFileSync(transcriptPath, "utf8"));
            spawns = parsed.spawns;
            toolCalls = parsed.toolCalls;
          }
        }
      }
    }

    return {
      promptTokens,
      completionTokens,
      costUsd,
      durationMs: Date.now() - started,
      rawOutput,
      transcriptPath: transcriptPath ? transcriptPath.replace(`${PHASE_ROOT}/`, "") : null,
      spawns,
      toolCalls,
      wfLog: await readCallLog(wfLogPath),
      error,
    };
  } finally {
    const archive = join(PHASE_ROOT, "results", "sandboxes", recordId);
    await rm(archive, { recursive: true, force: true }).catch(() => {});
    await mkdir(dirname(archive), { recursive: true });
    await cp(sandbox, archive, { recursive: true }).catch(() => {});
    await rm(sandbox, { recursive: true, force: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const manifestPath = join(PHASE_ROOT, "programs", args.exp, "manifest.json");
  const entries = await loadManifest(manifestPath);
  const resultsPath = join(PHASE_ROOT, "results", `${args.exp}.jsonl`);
  await mkdir(dirname(resultsPath), { recursive: true });

  const done = existsSync(resultsPath)
    ? collectDoneIds(await readFile(resultsPath, "utf8"))
    : new Set<string>();

  let calls = 0;
  for (const entry of entries) {
    if (args.only && !entry.id.includes(args.only)) continue;
    for (const modelName of args.models) {
      const model = resolveModel(modelName);
      for (let r = 1; r <= args.n; r++) {
        const recordId = `${entry.id}--${model.name}--r${r}`;
        if (done.has(recordId)) {
          console.log(`skip (done): ${recordId}`);
          continue;
        }
        if (calls >= args.maxCalls) {
          console.log(`max-calls (${args.maxCalls}) reached; stopping.`);
          return;
        }
        calls++;
        if (args.dryRun) {
          console.log(`dry-run: ${recordId}`);
          continue;
        }
        console.log(`run: ${recordId}`);
        const startedAt = new Date().toISOString();
        const partial = await runOne(entry, model.cliModel, recordId);
        const record: ResultRecord = {
          id: recordId,
          experiment: entry.experiment,
          runMode: "agentic",
          programPath: entry.programPath,
          variant: entry.variant,
          model: model.name,
          startedAt,
          ...partial,
        };
        await appendFile(resultsPath, JSON.stringify(record) + "\n");
        console.log(
          `  ${partial.error ? `ERROR: ${partial.error}` : "ok"} ` +
            `(${Math.round(partial.durationMs / 1000)}s, ${partial.wfLog.length} activity calls)`,
        );
      }
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
