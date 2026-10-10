#!/usr/bin/env node
/**
 * The acceptance matrix is intentionally a named runner rather than an
 * informal collection of green test files.  The release check remains broad;
 * this runner makes the agreed operational risks visible and repeatable.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const malaClaw = path.resolve(root, "..", "MalaClaw");

const longwriteCases = [
  ["configuration: quick/standard/thorough, stale generation, invalid ceilings", [
    "brief-fidelity.test.ts", "derived-defaults.test.ts", "paper-brief.test.ts", "sync-and-metrics.test.ts",
    "paper-policy-acceptance.test.ts",
  ]],
  ["evidence: rotation, rejected revisions, policy changes, legacy history", [
    "release-matrix.test.ts", "evidence-trust.test.ts", "evidence-certification.test.ts", "normalization-commit.test.ts",
  ]],
  ["recovery: provider failure, cached full text, malformed model output", [
    "fulltext.test.ts", "search-plan.test.ts", "semantic-screen.test.ts", "live-provider-boundary.test.ts",
  ]],
  ["engine state: observation/verifications, restart, approval", [
    "engine-state-boundary.test.ts", "workspace-lifecycle.test.ts", "cross-repo-corrective-canary.test.ts",
  ]],
  ["repair: outline reopening and stalled corrective rounds", [
    "recovery-repair.test.ts", "outline-review.test.ts", "gate-routing.test.ts",
  ]],
  ["release: missing artifacts and independently buildable bundle", [
    "publication.test.ts", "latex.test.ts", "latex-compile.test.ts", "visual-review.test.ts", "release-matrix.test.ts",
    "run-evaluation.test.ts",
  ]],
];

const engineCases = [
  "flow-fault-matrix.test.ts",
  "contract-engine-recovery.test.ts",
  "contract-engine-resume.test.ts",
  "contract-task-workspace.test.ts",
  "contract-engine-snapshot.test.ts",
  "flow-human-review.test.ts",
  "checked-modules.test.ts",
  "checked-example.test.ts",
];

function run(cwd, command, args) {
  const result = spawnSync(command, args, { cwd, stdio: "inherit", env: process.env });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

for (const [label, files] of longwriteCases) {
  process.stdout.write(`\n== ${label} ==\n`);
  run(root, "npm", ["run", "test", "--workspace=@mr-maliang/longwrite", "--", ...files]);
}

process.stdout.write("\n== MalaClaw engine recovery/isolation matrix ==\n");
run(malaClaw, "npm", ["test", "--", ...engineCases]);
process.stdout.write("\nAcceptance matrix passed.\n");
