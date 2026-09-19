import { afterEach, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  OBSERVATION_SNAPSHOT,
  createTaskWorkspace,
  destroyTaskWorkspace,
  injectEngineStateSnapshot,
} from "malaclaw/dist/lib/workflow/task-workspace.js";
import { compileModeToManifest } from "../src/lib/compiler.js";
import { loadMode } from "../src/lib/modes.js";
import { buildDiagnosisPacket } from "../src/lib/ops/diagnosis-packet.js";

/**
 * Engine facts cross the isolation boundary as engine-issued snapshots.
 *
 * `.malaclaw` is excluded while walking the canonical workspace, BEFORE any
 * declared read is matched, so a unit declaring `.malaclaw/observations/**`
 * receives nothing and its reads look satisfied. Diagnosis then assembled a
 * packet with an EMPTY measured history and chose a strategy from it — the
 * one unit that exists to see the whole history of an objective was the unit
 * guaranteed not to.
 *
 * The boundary is not the thing to relax. The engine derives the fact and
 * publishes it read-only, and the domain reads that.
 */

const dirs: string[] = [];
afterEach(async () => { while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true }); });

type Stage = { id?: string; reads?: string[]; owns?: string[]; writes?: string[]; optional_inputs?: string[]; inputs?: string[]; stages?: Stage[]; steps?: Stage[] };
const flatten = (stages: Stage[]): Stage[] =>
  stages.flatMap((stage) => [stage, ...flatten(stage.stages ?? []), ...flatten(stage.steps ?? [])]);

let compiled: Stage[];
beforeAll(async () => {
  const mode = await loadMode("auto_research_agentic");
  const manifest = compileModeToManifest(mode, {
    projectId: "engine-state", artifactType: "research_paper",
    topic: "memory architecture", researchProvider: "multi",
    researchPolicy: {
      targetCandidates: 240, queryBudget: 30, taxonomy: ["memory"],
      fulltextMaxSources: 40, allowPdfDownload: false, verificationMaxSources: 40,
      writingStrategy: "scaffold_then_revise", semanticScreenEnabled: true,
      outlineReviewEnabled: true, outlineReviewMaxRounds: 2, outlineApprovalMode: "auto",
      improvementMaxRounds: 2, workflowProfile: "deep",
    },
  } as never) as unknown as { workflow: { stages: Stage[] } };
  compiled = flatten(manifest.workflow.stages);
});

const ATTEMPT = {
  objective: "review_score", fingerprint: "review_score:global",
  capability: "targeted_research_expansion", effect: "acquire_additional_evidence",
  outcome: "unmet", attempt_ref: "attempt-1", action_id: "expand-corpus",
  metric: "review_score",
};

/** A canonical workspace holding one objective's attempt ledger. */
async function canonicalWorkspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "longwrite-engine-state-"));
  dirs.push(dir);
  await fs.mkdir(path.join(dir, "repair"), { recursive: true });
  await fs.mkdir(path.join(dir, "reports"), { recursive: true });
  await fs.mkdir(path.join(dir, "reviews"), { recursive: true });
  await fs.writeFile(path.join(dir, "repair", "attempts.jsonl"),
    `${JSON.stringify(ATTEMPT)}\n`, "utf-8");
  return dir;
}

const OBSERVATIONS = [
  { metric: "review_score", scope_key: "global", value: 0.61, sequence: 1, measured_at: "2026-09-01T00:00:00.000Z" },
  { metric: "review_score", scope_key: "global", value: 0.64, sequence: 2, measured_at: "2026-09-02T00:00:00.000Z" },
];

describe("R6 — diagnosis reads engine facts through the engine's own interface", () => {
  it("declares the engine snapshot rather than the raw observation store", () => {
    const stage = compiled.find((item) => item.id === "build_diagnosis_packet");
    expect(stage).toBeDefined();
    expect(stage!.reads ?? []).toContain(OBSERVATION_SNAPSHOT);
    // The raw store can never be materialized, so declaring it is a lie that
    // reads as satisfied.
    expect((stage!.reads ?? []).filter((read) => read.startsWith(".malaclaw/observations")))
      .toEqual([]);
  });

  it("no compiled stage declares mutable engine state", () => {
    const allowed = new Set([OBSERVATION_SNAPSHOT]);
    for (const stage of compiled) {
      const declared = [...(stage.reads ?? []), ...(stage.inputs ?? []), ...(stage.optional_inputs ?? [])]
        .filter((read) => read.startsWith(".malaclaw/"));
      const forbidden = declared.filter((read) => !allowed.has(read));
      expect(forbidden, `${stage.id} declares engine state it cannot be given: ${forbidden.join(", ")}`)
        .toEqual([]);
    }
  });

  it("sees the measured history inside an isolated task workspace", async () => {
    const canonical = await canonicalWorkspace();
    const stage = compiled.find((item) => item.id === "build_diagnosis_packet")!;
    const unit = {
      unitKey: "build_diagnosis_packet", reads: stage.reads ?? [],
      writes: stage.writes ?? [], owns: stage.owns ?? [],
    };
    const task = await createTaskWorkspace(canonical, unit, { invocationId: "diag-1", snapshotId: "snap-1" });
    try {
      await injectEngineStateSnapshot(task, unit.reads, { observations: () => OBSERVATIONS });

      const packet = await buildDiagnosisPacket(task.root, "review_score");

      // The reported defect: canonical diagnosis saw the recorded history and
      // the isolated stage saw none, so it chose a strategy blind.
      expect(packet.observations).toHaveLength(2);
      expect(packet.observations.at(-1)).toMatchObject({ metric: "review_score", value: 0.64 });
    } finally {
      await destroyTaskWorkspace(task);
    }
  });

  it("refuses to diagnose from a snapshot the engine could not build", async () => {
    const canonical = await canonicalWorkspace();
    const stage = compiled.find((item) => item.id === "build_diagnosis_packet")!;
    const unit = {
      unitKey: "build_diagnosis_packet", reads: stage.reads ?? [],
      writes: stage.writes ?? [], owns: stage.owns ?? [],
    };
    const task = await createTaskWorkspace(canonical, unit, { invocationId: "diag-2", snapshotId: "snap-2" });
    try {
      await injectEngineStateSnapshot(task, unit.reads, {
        observations: () => { throw new Error("malformed observation: verifications/x.json — Required"); },
      });

      // Silently diagnosing from an empty history is how a stalled objective
      // gets a strategy chosen from nothing.
      await expect(buildDiagnosisPacket(task.root, "review_score"))
        .rejects.toThrow(/malformed observation|could not be read/i);
    } finally {
      await destroyTaskWorkspace(task);
    }
  });
});

describe("R6 — checkpoint backfill is not a routine isolated stage", () => {
  it("schedules no stage that depends on reading the checkpoint tree", () => {
    // Recovering evidence means reading artifact BODIES stored inside
    // checkpoints. A worker cannot be given those without handing it engine
    // state, and MalaClaw must not learn what `source-packets.json` is just
    // to export it. The durable path is certification, which already carries
    // every certified entry forward across rounds.
    const backfill = compiled.find((item) => item.id === "quality_backfill_validated_evidence_history");
    expect(backfill).toBeUndefined();
  });
});
