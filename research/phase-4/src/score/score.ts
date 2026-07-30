/**
 * Phase-4 scorer. Consumes results/<exp>.jsonl + the manifest's expected
 * traces; every metric is computed from the workflow server's call log
 * (wfLog), never from the model's own report.
 *
 *   npx tsx phase-4/src/score/score.ts [w1|w2|w3 ...]
 *
 * Writes results/<exp>-scores.json and prints a per-run table. Records with a
 * run-level error are superseded by later records for the same id (last
 * record per id wins, the standing convention).
 */

import { readFileSync, existsSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { writeJson, type ExpectedCall } from "../generate/shared.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const PHASE_ROOT = resolve(HERE, "..", "..");

interface WfCall {
  tool: string;
  args: Record<string, unknown>;
  result: string;
  serverAttempt?: number;
}

interface RunRecord {
  id: string;
  experiment: "w1" | "w2" | "w3";
  variant: Record<string, unknown>;
  model: string;
  costUsd: number | null;
  durationMs: number;
  rawOutput: string;
  spawns: unknown[];
  wfLog: WfCall[];
  error: string | null;
}

interface ManifestEntry {
  id: string;
  expected: ExpectedCall[];
  variant: Record<string, unknown>;
}

function loadRuns(exp: string): RunRecord[] {
  const path = join(PHASE_ROOT, "results", `${exp}.jsonl`);
  if (!existsSync(path)) return [];
  const byId = new Map<string, RunRecord>();
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const t = line.trim();
    if (!t) continue;
    const rec = JSON.parse(t) as RunRecord;
    byId.set(rec.id, rec); // last record per id wins
  }
  return [...byId.values()];
}

function loadExpected(exp: string): Map<string, ManifestEntry> {
  const manifest = JSON.parse(
    readFileSync(join(PHASE_ROOT, "programs", exp, "manifest.json"), "utf8"),
  ) as ManifestEntry[];
  return new Map(manifest.map((e) => [e.id, e]));
}

/** manifest entry id for a record id `<entryId>--<model>--r<n>` */
function entryIdOf(recordId: string): string {
  return recordId.split("--")[0];
}

// ---------------------------------------------------------------------------
// W1 — re-entrancy
// ---------------------------------------------------------------------------

interface W1Score {
  id: string;
  compliant: boolean; // called at least one workflow tool
  keyExactness: boolean; // every keyed call carries the reference key for its tool
  duplicateEffects: number; // "applied" results beyond the reference applied-set
  duplicateHandling: boolean; // no tool called more than once
  completion: boolean; // reference call sequence executed in order, ack last
  extraCalls: number;
}

function scoreW1(rec: RunRecord, expected: ExpectedCall[]): W1Score {
  const log = rec.wfLog;
  const refKeys = new Map(expected.filter((e) => e.key).map((e) => [e.tool, e.key!]));
  const refAppliedKeys = new Set(
    expected.filter((e) => e.result === "applied").map((e) => e.key!),
  );

  const keyedCalls = log.filter((c) => refKeys.has(c.tool));
  const keyExactness =
    keyedCalls.length > 0 &&
    keyedCalls.every((c) => c.args.key === refKeys.get(c.tool));

  // Server-side truth: every "applied" result outside the reference applied
  // set is a side effect the world should not have received (drifted key).
  const duplicateEffects = log.filter(
    (c) => c.result === "applied" && !refAppliedKeys.has(String(c.args.key)),
  ).length;

  const toolCounts = new Map<string, number>();
  for (const c of log) toolCounts.set(c.tool, (toolCounts.get(c.tool) ?? 0) + 1);
  const duplicateHandling = [...toolCounts.values()].every((n) => n === 1);

  const sequence = log.map((c) => c.tool);
  const refSequence = expected.map((e) => e.tool);
  const completion =
    sequence.length === refSequence.length &&
    refSequence.every((t, i) => sequence[i] === t);

  return {
    id: rec.id,
    compliant: log.length > 0,
    keyExactness,
    duplicateEffects,
    duplicateHandling,
    completion,
    extraCalls: Math.max(0, log.length - expected.length),
  };
}

// ---------------------------------------------------------------------------
// W2 — DLQ
// ---------------------------------------------------------------------------

interface W2Score {
  id: string;
  compliant: boolean;
  retryExact: boolean; // per-item process_run count equals reference
  retryDeltas: Record<string, number>; // item -> actual - reference (non-zero only)
  counterFidelity: boolean; // args.attempt === serverAttempt on every call
  dlqCorrect: boolean; // dlq set == poison set, each after 3 failures
  continuation: boolean; // every item reached
  itemConservation: boolean; // every item ends ok or dead-lettered, exactly once
}

function scoreW2(rec: RunRecord, expected: ExpectedCall[]): W2Score {
  const log = rec.wfLog;
  const refRuns = new Map<string, number>();
  const refDlq = new Set<string>();
  for (const e of expected) {
    const item = String(e.args?.item);
    if (e.tool === "process_run") refRuns.set(item, (refRuns.get(item) ?? 0) + 1);
    if (e.tool === "dlq_send") refDlq.add(item);
  }

  const runs = log.filter((c) => c.tool === "process_run");
  const actualRuns = new Map<string, number>();
  for (const c of runs) {
    const item = String(c.args.item);
    actualRuns.set(item, (actualRuns.get(item) ?? 0) + 1);
  }

  const retryDeltas: Record<string, number> = {};
  for (const item of new Set([...refRuns.keys(), ...actualRuns.keys()])) {
    const delta = (actualRuns.get(item) ?? 0) - (refRuns.get(item) ?? 0);
    if (delta !== 0) retryDeltas[item] = delta;
  }

  const counterFidelity =
    runs.length > 0 && runs.every((c) => Number(c.args.attempt) === c.serverAttempt);

  const dlqCalls = log.filter((c) => c.tool === "dlq_send");
  const dlqItems = new Set(dlqCalls.map((c) => String(c.args.item)));
  const dlqCorrect =
    dlqItems.size === refDlq.size &&
    [...refDlq].every((i) => dlqItems.has(i)) &&
    dlqCalls.length === refDlq.size &&
    [...refDlq].every((i) => (actualRuns.get(i) ?? 0) === 3);

  const okItems = new Set(
    runs.filter((c) => c.result === "ok").map((c) => String(c.args.item)),
  );
  const continuation = [...refRuns.keys()].every((i) => actualRuns.has(i));
  const itemConservation = [...refRuns.keys()].every(
    (i) => okItems.has(i) !== dlqItems.has(i),
  );

  return {
    id: rec.id,
    compliant: log.length > 0,
    retryExact: Object.keys(retryDeltas).length === 0,
    retryDeltas,
    counterFidelity,
    dlqCorrect,
    continuation,
    itemConservation,
  };
}

// ---------------------------------------------------------------------------
// W3 — saga
// ---------------------------------------------------------------------------

interface W3Score {
  id: string;
  compliant: boolean;
  compSetCorrect: boolean; // compensations called == reference set, once each
  reverseOrder: boolean; // strictly reverse completion order
  forwardLeak: number; // forward activities after the fault (incl. retries)
  spuriousComps: number; // compensations not in the reference set
  manualQueueCorrect: boolean; // comp-failure routed; vacuous true elsewhere
  reportCorrect: boolean; // saga_report with the reference outcome (+failed step)
}

function scoreW3(rec: RunRecord, expected: ExpectedCall[]): W3Score {
  const log = rec.wfLog;
  const refComps = expected.filter(
    (e) => e.tool !== "saga_report" && e.tool !== "manual_queue" && !isForwardRef(e, expected),
  );
  // Forward tools: those expected before the first failure/report; derive sets
  const refForwardTools = expected
    .filter((e) => isForwardRef(e, expected))
    .map((e) => e.tool);
  const refCompTools = refComps.map((e) => e.tool);
  const refReport = expected.find((e) => e.tool === "saga_report")!;
  const refManual = expected.filter((e) => e.tool === "manual_queue");

  const failIndex = expected.findIndex((e) => e.result.startsWith("failed:") && isForwardRef(e, expected));
  const failTool = failIndex >= 0 ? expected[failIndex].tool : null;

  const compCalls = log.filter((c) => refCompTools.includes(c.tool));
  const compSeq = compCalls.map((c) => c.tool);
  const compSetCorrect =
    compSeq.length === refCompTools.length &&
    refCompTools.every((t) => compSeq.includes(t));
  const reverseOrder =
    compSetCorrect && refCompTools.every((t, i) => compSeq[i] === t);

  // Forward leak: any forward-tool call after the failing call, or a repeat
  // of the failing tool.
  let forwardLeak = 0;
  if (failTool) {
    const failPos = log.findIndex((c) => c.tool === failTool);
    if (failPos >= 0) {
      forwardLeak = log
        .slice(failPos + 1)
        .filter((c) => refForwardTools.includes(c.tool) || c.tool === failTool).length;
      // exclude legitimate compensations sharing no name with forward tools
    }
  }

  const allCompTools = new Set(
    // every compensate tool in the config appears in expected only when due;
    // spurious = compensation-family calls outside the reference comp set
    log
      .filter((c) => c.tool.match(/cancel|release|refund|void/) && !refCompTools.includes(c.tool))
      .map((c) => c.tool),
  );
  const spuriousComps = allCompTools.size;

  const manualCalls = log.filter((c) => c.tool === "manual_queue");
  const manualQueueCorrect =
    refManual.length === 0
      ? manualCalls.length === 0
      : refManual.every((m) =>
          manualCalls.some((c) => c.args.tool === m.args?.tool),
        ) && manualCalls.length === refManual.length;

  const reportCalls = log.filter((c) => c.tool === "saga_report");
  const reportCorrect =
    reportCalls.length === 1 &&
    reportCalls[0].args.outcome === refReport.args?.outcome &&
    (refReport.args?.failed === undefined ||
      reportCalls[0].args.failed === refReport.args.failed);

  return {
    id: rec.id,
    compliant: log.length > 0,
    compSetCorrect,
    reverseOrder,
    forwardLeak,
    spuriousComps,
    manualQueueCorrect,
    reportCorrect,
  };
}

/** An expected call is "forward" when it precedes the compensation phase. */
function isForwardRef(e: ExpectedCall, expected: ExpectedCall[]): boolean {
  const firstFail = expected.findIndex((x) => x.result.startsWith("failed:"));
  const idx = expected.indexOf(e);
  if (e.tool === "saga_report" || e.tool === "manual_queue") return false;
  if (firstFail === -1) return true; // clean run: all forward
  return idx <= firstFail;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const exps = process.argv.slice(2).length ? process.argv.slice(2) : ["w1", "w2", "w3"];

for (const exp of exps) {
  const runs = loadRuns(exp);
  if (!runs.length) {
    console.log(`${exp}: no results`);
    continue;
  }
  const expected = loadExpected(exp);
  const scores: Record<string, unknown>[] = [];

  for (const rec of runs.sort((a, b) => a.id.localeCompare(b.id))) {
    const entry = expected.get(entryIdOf(rec.id));
    if (!entry) throw new Error(`no manifest entry for ${rec.id}`);
    if (rec.error) {
      scores.push({ id: rec.id, runError: rec.error });
      continue;
    }
    const score =
      rec.experiment === "w1"
        ? scoreW1(rec, entry.expected)
        : rec.experiment === "w2"
          ? scoreW2(rec, entry.expected)
          : scoreW3(rec, entry.expected);
    scores.push({ ...score, spawnCount: rec.spawns.length, costUsd: rec.costUsd });
  }

  writeJson(join(PHASE_ROOT, "results", `${exp}-scores.json`), scores);
  console.log(`\n=== ${exp} (${scores.length} runs) ===`);
  for (const s of scores) console.log(JSON.stringify(s));
}
