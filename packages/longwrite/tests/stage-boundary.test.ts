import { afterEach, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createTaskWorkspace, destroyTaskWorkspace } from "malaclaw/dist/lib/workflow/task-workspace.js";
import { diffTaskWorkspace, validateDiff } from "malaclaw/dist/lib/workflow/effects.js";
import { compileModeToManifest } from "../src/lib/compiler.js";
import { loadMode } from "../src/lib/modes.js";
import { runInit } from "../src/commands/init.js";
import { buildEvidenceIndex } from "../src/lib/research/evidence.js";

/**
 * Stages, run where they actually run.
 *
 * A command test populates a whole workspace and calls a function. Production
 * gives the command ONLY its declared reads and rejects any write it did not
 * declare. So a function test can pass while the stage it belongs to is
 * guaranteed to fail — or, worse, guaranteed to silently do less work and
 * report success.
 *
 * These run the real MalaClaw boundary: materialize a task workspace from the
 * compiled envelope, act inside it, then ask the engine's own diff whether
 * what happened was allowed.
 */

const dirs: string[] = [];
afterEach(async () => { while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true }); });

type Stage = {
  id?: string; reads?: string[]; owns?: string[]; writes?: string[];
  stages?: Stage[]; steps?: Stage[];
};

function flatten(stages: Stage[]): Stage[] {
  return stages.flatMap((stage) => [stage, ...flatten(stage.stages ?? []), ...flatten(stage.steps ?? [])]);
}

let compiled: Stage[];
beforeAll(async () => {
  const mode = await loadMode("auto_research_agentic");
  const manifest = compileModeToManifest(mode, {
    projectId: "stage-boundary", artifactType: "research_paper",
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

function stage(id: string): Stage {
  const found = compiled.find((item) => item.id === id);
  if (!found) throw new Error(`no compiled stage ${id}`);
  return found;
}

function unitFor(id: string): { unitKey: string; reads: string[]; writes: string[]; owns: string[] } {
  const found = stage(id);
  return { unitKey: id, reads: found.reads ?? [], writes: found.writes ?? [], owns: found.owns ?? [] };
}

const FULLTEXT_A = "Memory architecture stores episodic traces. Planning retrieves traces before tool use. The method reports a retrieval ablation on held-out tasks.";
const FULLTEXT_B = "The comparison baseline stores concise task summaries. It reports lower retrieval cost under the same planning setting.";

const source = (id: string) => ({
  id, title: `${id} memory architecture`, authors: ["Author"], year: 2026,
  venue: "ICLR", url: `https://example.test/${id}`,
  abstract: `${id} studies memory architecture and planning with evaluated retrieval methods.`,
  source: "arxiv", topics: ["memory architecture", "planning"],
  identifiers: { arxiv_id: "2601.00001" }, quality_score: 0.9,
  score_rationale: "fixture", citation_depth: "A", citation_depth_rationale: "metadata fixture",
});

/** A canonical workspace with two ingested full-text bodies. */
async function canonicalWorkspace(options: { ingested?: boolean } = {}): Promise<string> {
  const ingested = options.ingested ?? true;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "longwrite-boundary-"));
  dirs.push(dir);
  await runInit(dir, {
    mode: "auto_research_agentic", topic: "Memory architecture",
    researchProvider: "multi", taxonomy: ["memory architecture"],
  });
  const ids = ["paper-a", "paper-b"];
  await fs.writeFile(path.join(dir, "sources", "classified_sources.jsonl"),
    `${ids.map((id) => JSON.stringify(source(id))).join("\n")}\n`, "utf-8");
  await fs.mkdir(path.join(dir, "fulltext"), { recursive: true });
  if (ingested) {
    await fs.writeFile(path.join(dir, "fulltext", "paper-a.md"), FULLTEXT_A, "utf-8");
    await fs.writeFile(path.join(dir, "fulltext", "paper-b.md"), FULLTEXT_B, "utf-8");
  }
  await fs.writeFile(path.join(dir, "fulltext", "manifest.json"), JSON.stringify({
    results: ids.map((id) => ingested
      ? { sourceId: id, status: "ingested", path: `fulltext/${id}.md` }
      : { sourceId: id, status: "failed", path: null }),
  }), "utf-8");
  return dir;
}

describe("R1 — evidence indexing produces real chunks inside its task workspace", () => {
  it("indexes the same corpus in isolation as it does canonically", async () => {
    const canonical = await canonicalWorkspace();
    const canonicalResult = await buildEvidenceIndex(canonical);
    // Not a vacuous baseline: the fixture really does chunk.
    expect(canonicalResult.chunks).toBeGreaterThan(0);

    const unit = unitFor("evidence_index");
    const task = await createTaskWorkspace(canonical, unit, { invocationId: "index-1", snapshotId: "snap-1" });
    try {
      const isolated = await buildEvidenceIndex(task.root);

      // The reported defect: the isolated stage reported success with zero
      // chunks, because `fulltext/*.md` was never staged and the readdir
      // failure became `entries = []`.
      expect(isolated.chunks).toBe(canonicalResult.chunks);
      expect(isolated.sources).toBe(canonicalResult.sources);

      const diff = await diffTaskWorkspace(task, unit);
      expect(diff.undeclared).toEqual([]);
      expect(validateDiff(diff, unit)).toBeNull();
    } finally {
      await destroyTaskWorkspace(task);
    }
  });

  it("refuses to report success when ingested bodies are recorded but unreadable", async () => {
    // The honest failure mode: the manifest says two documents were ingested,
    // so an empty index is not "no literature" — it is a broken workspace.
    const canonical = await canonicalWorkspace();
    await fs.rm(path.join(canonical, "fulltext", "paper-a.md"));
    await fs.rm(path.join(canonical, "fulltext", "paper-b.md"));

    await expect(buildEvidenceIndex(canonical)).rejects.toThrow(/ingested/i);
  });

  it("still reports an honest empty index when no source was ever ingested", async () => {
    // Genuinely insufficient literature must stay an ordinary, reportable
    // outcome — not an exception, which would deny the recovery loop a result
    // it can act on.
    const canonical = await canonicalWorkspace({ ingested: false });

    const result = await buildEvidenceIndex(canonical);

    expect(result.chunks).toBe(0);
  });
});

describe("R4 — a stage that merges shared state is given the previous value", () => {
  /** Every compiled stage that owns one of the shared merge artifacts. */
  const MERGE_ARTIFACTS = ["reports/metrics.json", "reports/score-history.json"];

  it("materializes the existing artifact for every stage that merges into it", async () => {
    const canonical = await canonicalWorkspace();
    await fs.mkdir(path.join(canonical, "reports"), { recursive: true });
    // Values written by OTHER stages, which a merge writer must not erase.
    await fs.writeFile(path.join(canonical, "reports", "metrics.json"), JSON.stringify({
      corpus_candidates: 240, cited_sources: 31, review_score: 0.82,
    }, null, 2), "utf-8");
    await fs.writeFile(path.join(canonical, "reports", "score-history.json"), JSON.stringify({
      version: 1, rounds: [{ round: 1, score: 0.7 }],
    }, null, 2), "utf-8");

    const merging = compiled.filter((item) =>
      item.id !== undefined && MERGE_ARTIFACTS.some((artifact) => (item.owns ?? []).includes(artifact)));
    expect(merging.length).toBeGreaterThan(3);

    for (const item of merging) {
      const unit = unitFor(item.id!);
      const task = await createTaskWorkspace(canonical, unit, { invocationId: `merge-${item.id}`, snapshotId: "snap" });
      try {
        for (const artifact of MERGE_ARTIFACTS) {
          if (!(item.owns ?? []).includes(artifact)) continue;
          // Present, and holding the OTHER stages' values. Without this the
          // writer spreads `{}` and commits a file containing only its own key.
          const staged = await fs.readFile(path.join(task.root, artifact), "utf-8")
            .catch(() => undefined);
          expect(staged, `${item.id} merges ${artifact} but it was not staged into its task workspace`)
            .toBeDefined();
          expect(Object.keys(JSON.parse(staged!)).length).toBeGreaterThan(1);
        }
      } finally {
        await destroyTaskWorkspace(task);
      }
    }
  });

  it("commits a merged metric snapshot without losing unrelated values", async () => {
    const canonical = await canonicalWorkspace();
    await fs.mkdir(path.join(canonical, "reports"), { recursive: true });
    await fs.writeFile(path.join(canonical, "reports", "metrics.json"), JSON.stringify({
      corpus_candidates: 240, cited_sources: 31, review_score: 0.82,
    }, null, 2), "utf-8");

    const unit = unitFor("render_visual_review");
    const task = await createTaskWorkspace(canonical, unit, { invocationId: "visual-1", snapshotId: "snap-2" });
    try {
      // Exactly what `writeVisualRenderabilityMetric` does: load, spread, add.
      const target = path.join(task.root, "reports", "metrics.json");
      let metrics: Record<string, unknown> = {};
      try {
        metrics = JSON.parse(await fs.readFile(target, "utf8")) as Record<string, unknown>;
      } catch { /* the defect: this used to be the path taken */ }
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, `${JSON.stringify({ ...metrics, visual_reviewable_pages: 4 }, null, 2)}\n`, "utf8");

      const committed = JSON.parse(await fs.readFile(target, "utf-8")) as Record<string, unknown>;
      expect(committed).toMatchObject({
        corpus_candidates: 240, cited_sources: 31, review_score: 0.82, visual_reviewable_pages: 4,
      });

      const diff = await diffTaskWorkspace(task, unit);
      expect(diff.undeclared).toEqual([]);
      expect(validateDiff(diff, unit)).toBeNull();
    } finally {
      await destroyTaskWorkspace(task);
    }
  });
});
