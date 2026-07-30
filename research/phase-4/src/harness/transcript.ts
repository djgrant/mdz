/**
 * Transcript + manifest utilities for the phase-4 harness. Generic helpers
 * copied from phase-3/src/harness/transcript.ts (phase folders keep their own
 * code; phase-3 is frozen); the manifest contract is phase-4's.
 */

import { existsSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type { ManifestEntry } from "../generate/shared.ts";

export type { ManifestEntry };

export async function loadManifest(path: string): Promise<ManifestEntry[]> {
  const text = await readFile(path, "utf8");
  const parsed = JSON.parse(text);
  const entries: ManifestEntry[] = Array.isArray(parsed) ? parsed : (parsed.entries ?? []);
  for (const e of entries) {
    if (!e.id) throw new Error("manifest entry missing id");
    if (!e.experiment) throw new Error(`entry ${e.id} missing experiment`);
  }
  return entries;
}

/** Ids already recorded WITHOUT a run-level error are skipped on resume. */
export function collectDoneIds(jsonlText: string): Set<string> {
  const done = new Set<string>();
  for (const line of jsonlText.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      const rec = JSON.parse(t) as { id?: string; error?: unknown };
      if (rec.id && !rec.error) done.add(rec.id);
    } catch {
      /* skip corrupt line */
    }
  }
  return done;
}

export function mungeCwd(cwd: string): string {
  return cwd.replace(/[/.]/g, "-");
}

export function findTranscript(cwd: string, sessionId: string): string | null {
  const projectsRoot = join(homedir(), ".claude", "projects");
  const direct = join(projectsRoot, mungeCwd(cwd), `${sessionId}.jsonl`);
  if (existsSync(direct)) return direct;

  if (!existsSync(projectsRoot)) return null;
  for (const dir of readdirSync(projectsRoot)) {
    const candidate = join(projectsRoot, dir, `${sessionId}.jsonl`);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export interface Spawn {
  subagentType: string | null;
  prompt: string | null;
  description?: string | null;
}

export interface ToolCall {
  name: string;
  input: Record<string, unknown>;
}

const SPAWN_TOOL_NAMES = new Set(["Task", "Agent"]);

export function parseTranscript(jsonlText: string): { spawns: Spawn[]; toolCalls: ToolCall[] } {
  const spawns: Spawn[] = [];
  const toolCalls: ToolCall[] = [];

  for (const line of jsonlText.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    let event: unknown;
    try {
      event = JSON.parse(t);
    } catch {
      continue;
    }
    for (const block of toolUseBlocks(event)) {
      const name = String(block.name ?? "");
      const input = (block.input ?? {}) as Record<string, unknown>;
      if (SPAWN_TOOL_NAMES.has(name)) {
        spawns.push({
          subagentType:
            (input.subagent_type as string) ?? (input.subagentType as string) ?? null,
          prompt: (input.prompt as string) ?? null,
          description: (input.description as string) ?? null,
        });
      } else if (name.startsWith("mcp__")) {
        toolCalls.push({ name, input });
      }
    }
  }
  return { spawns, toolCalls };
}

function toolUseBlocks(event: unknown): { name?: unknown; input?: unknown }[] {
  if (!event || typeof event !== "object") return [];
  const message = (event as { message?: unknown }).message;
  if (!message || typeof message !== "object") return [];
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return [];
  return content.filter(
    (b): b is { type: string; name?: unknown; input?: unknown } =>
      !!b && typeof b === "object" && (b as { type?: unknown }).type === "tool_use",
  );
}

/** Read a JSONL call-log file (WF_LOG) into parsed entries. */
export async function readCallLog(path: string): Promise<Record<string, unknown>[]> {
  if (!existsSync(path)) return [];
  const text = await readFile(path, "utf8");
  const out: Record<string, unknown>[] = [];
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      out.push(JSON.parse(t) as Record<string, unknown>);
    } catch {
      /* skip */
    }
  }
  return out;
}
