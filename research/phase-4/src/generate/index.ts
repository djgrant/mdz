/**
 * Generate the phase-4 manifests + workflow-server configs.
 *
 *   npx tsx phase-4/src/generate/index.ts
 *
 * Writes programs/<exp>/manifest.json and config-*.json next to each program.
 */

import { join } from "node:path";

import { buildW1 } from "./w1.ts";
import { buildW2 } from "./w2.ts";
import { buildW3 } from "./w3.ts";
import { PROGRAMS_DIR, writeJson, type ManifestEntry } from "./shared.ts";

const builders: Record<string, () => ManifestEntry[]> = {
  w1: buildW1,
  w2: buildW2,
  w3: buildW3,
};

for (const [exp, build] of Object.entries(builders)) {
  const entries = build();
  writeJson(join(PROGRAMS_DIR, exp, "manifest.json"), entries);
  console.log(`${exp}: ${entries.length} entries`);
}
