import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createTaskWorkspace, destroyTaskWorkspace } from "malaclaw/dist/lib/workflow/task-workspace.js";
import { diffTaskWorkspace, validateDiff } from "malaclaw/dist/lib/workflow/effects.js";
import { compileModeToManifest } from "../src/lib/compiler.js";
import { loadMode } from "../src/lib/modes.js";
import { runInit } from "../src/commands/init.js";
import { repairSourceEvidencePackets, selectSourceEvidenceCandidates } from "../src/lib/research/semantic-screen.js";

/**
 * A repair that succeeds must also be committable.
 *
 * When the model returns fenced JSON the validator unwraps it, rewrites the
 * artifact, and keeps the original bytes as
 * `<artifact>.pre-normalization.md`. That backup is a real write. It was not
 * in the stage's envelope, so the engine rejected the whole attempt as
 * `undeclared_write` — the normalization worked, and the repaired output was
 * discarded anyway.
 *
 * Validating the repair function in isolation could never see this: the
 * failure is in the commit, one layer past where the function returns. These
 * tests run the repair INSIDE a materialized task workspace and then ask
 * MalaClaw's own effect diff whether what happened was allowed.
 */

const dirs: string[] = [];
afterEach(async () => { while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true }); });

type Stage = { id?: string; reads?: string[]; owns?: string[]; writes?: string[]; stages?: Stage[]; steps?: Stage[] };

function flatten(stages: Stage[]): Stage[] {
  return stages.flatMap((stage) => [stage, ...flatten(stage.stages ?? []), ...flatten(stage.steps ?? [])]);
}

async function compiledStage(id: string): Promise<Stage> {
  const mode = await loadMode("auto_research_agentic");
  const manifest = compileModeToManifest(mode, {
    projectId: "normalization", artifactType: "research_paper",
    topic: "memory architecture", researchProvider: "multi",
    researchPolicy: {
      targetCandidates: 240, queryBudget: 30, taxonomy: ["memory"],
      fulltextMaxSources: 40, allowPdfDownload: false, verificationMaxSources: 40,
      writingStrategy: "scaffold_then_revise", semanticScreenEnabled: true,
      outlineReviewEnabled: true, outlineReviewMaxRounds: 2, outlineApprovalMode: "auto",
      improvementMaxRounds: 2, workflowProfile: "deep",
    },
  } as never) as unknown as { workflow: { stages: Stage[] } };
  const stage = flatten(manifest.workflow.stages).find((item) => item.id === id);
  if (!stage) throw new Error(`no compiled stage ${id}`);
  return stage;
}

const FULLTEXT = "Memory architecture stores episodic traces. Planning retrieves traces before tool use.";

/** A canonical workspace with one ingested, screened, approved candidate. */
async function canonicalWorkspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "longwrite-normalize-"));
  dirs.push(dir);
  await runInit(dir, {
    mode: "auto_research_agentic", topic: "Memory architecture",
    researchProvider: "multi", taxonomy: ["memory architecture"],
  });
  await fs.writeFile(path.join(dir, "sources", "classified_sources.jsonl"), `${JSON.stringify({
    id: "paper-a", title: "paper-a memory architecture", authors: ["Author"], year: 2026,
    venue: "ICLR", url: "https://example.test/paper-a",
    abstract: "paper-a studies memory architecture and planning with evaluated retrieval methods.",
    source: "arxiv", topics: ["memory architecture"], identifiers: { arxiv_id: "2601.00001" },
    quality_score: 0.9, score_rationale: "fixture",
    citation_depth: "A", citation_depth_rationale: "metadata fixture",
  })}\n`, "utf-8");
  await fs.writeFile(path.join(dir, "sources", "semantic-screening.json"), JSON.stringify({
    version: 1,
    screenings: [{
      source_id: "paper-a", taxonomy_cells: ["memory architecture"], chapter_role: "protagonist",
      semantic_relevance: "high",
      rationale: "It directly presents a memory architecture and evaluates its planning consequences.",
      recommended_depth: "A", fulltext_priority: true,
    }],
  }), "utf-8");
  await fs.mkdir(path.join(dir, "fulltext"), { recursive: true });
  await fs.writeFile(path.join(dir, "fulltext", "paper-a.md"), FULLTEXT, "utf-8");
  await fs.writeFile(path.join(dir, "fulltext", "manifest.json"), JSON.stringify({
    results: [{ sourceId: "paper-a", status: "ingested", path: "fulltext/paper-a.md" }],
  }), "utf-8");
  await selectSourceEvidenceCandidates(dir);
  await fs.mkdir(path.join(dir, "evidence"), { recursive: true });
  return dir;
}

/** Exactly what the worker would have produced: a fenced envelope. */
const FENCED_PACKETS = "```json\n" + JSON.stringify({
  version: 1,
  packets: [{
    source_id: "paper-a", recommended_depth: "B",
    claims: [{
      claim: "The method stores episodic traces for later retrieval.",
      supporting_excerpt: "Memory architecture stores episodic traces",
      locator: "opening", comparison_dimensions: [], limitations: [],
    }],
  }],
}, null, 2) + "\n```";

describe("normalization survives the commit boundary", () => {
  it("declares the backup a repair validator writes", async () => {
    const stage = await compiledStage("source_evidence_extract");

    expect(stage.owns).toContain("evidence/source-packets.json.pre-normalization.md");
  });

  it("commits a normalized artifact without an undeclared write", async () => {
    const canonical = await canonicalWorkspace();
    const stage = await compiledStage("source_evidence_extract");
    const unit = {
      unitKey: "source_evidence_extract", reads: stage.reads ?? [],
      writes: stage.writes ?? [], owns: stage.owns ?? [],
    };
    const task = await createTaskWorkspace(canonical, unit, {
      invocationId: "normalize-1", snapshotId: "snap-1",
    });

    try {
      // The worker writes its fenced output into the TASK workspace.
      await fs.mkdir(path.join(task.root, "evidence"), { recursive: true });
      await fs.writeFile(path.join(task.root, "evidence", "source-packets.json"), FENCED_PACKETS, "utf-8");

      const result = await repairSourceEvidencePackets(task.root);
      expect(result.normalized).toBe(true);
      // The backup really is written — this is not a vacuous pass.
      await expect(fs.access(path.join(task.root, "evidence", "source-packets.json.pre-normalization.md")))
        .resolves.toBeUndefined();

      const diff = await diffTaskWorkspace(task, unit);

      // The reported failure: the commit rejected a successful repair.
      expect(diff.undeclared).toEqual([]);
      expect(validateDiff(diff, unit)).toBeNull();
      // `writes` mirrors `owns`, so an allowed backup lands in `declared`;
      // what matters is that the commit accounted for it either way.
      expect([...diff.declared, ...diff.owned])
        .toContain("evidence/source-packets.json.pre-normalization.md");
    } finally {
      await destroyTaskWorkspace(task);
    }
  });

  it("still rejects a write the stage genuinely does not own", async () => {
    const canonical = await canonicalWorkspace();
    const stage = await compiledStage("source_evidence_extract");
    const unit = {
      unitKey: "source_evidence_extract", reads: stage.reads ?? [],
      writes: stage.writes ?? [], owns: stage.owns ?? [],
    };
    const task = await createTaskWorkspace(canonical, unit, {
      invocationId: "normalize-2", snapshotId: "snap-2",
    });

    try {
      await fs.mkdir(path.join(task.root, "evidence"), { recursive: true });
      await fs.writeFile(path.join(task.root, "evidence", "source-packets.json"), FENCED_PACKETS, "utf-8");
      await repairSourceEvidencePackets(task.root);
      // Widening the envelope for backups must not have widened it generally.
      await fs.writeFile(path.join(task.root, "outline.md"), "# not this stage's artifact", "utf-8");

      const diff = await diffTaskWorkspace(task, unit);

      expect(diff.undeclared).toContain("outline.md");
      expect(validateDiff(diff, unit)).toBe("undeclared_write");
    } finally {
      await destroyTaskWorkspace(task);
    }
  });

  it("gives every repair-validated stage an envelope for its backups", async () => {
    const mode = await loadMode("auto_research_agentic");
    const manifest = compileModeToManifest(mode, {
      projectId: "normalization", artifactType: "research_paper",
      topic: "memory architecture", researchProvider: "multi",
      researchPolicy: {
        targetCandidates: 240, queryBudget: 30, taxonomy: ["memory"],
        fulltextMaxSources: 40, allowPdfDownload: false, verificationMaxSources: 40,
        writingStrategy: "scaffold_then_revise", semanticScreenEnabled: true,
        outlineReviewEnabled: true, outlineReviewMaxRounds: 2, outlineApprovalMode: "auto",
        improvementMaxRounds: 2, workflowProfile: "deep",
      },
    } as never) as unknown as { workflow: { stages: Stage[] } };

    const repairing = flatten(manifest.workflow.stages)
      .filter((stage) => Array.isArray((stage as { validator_commands?: unknown[] }).validator_commands)
        && ((stage as { validator_commands?: unknown[] }).validator_commands?.length ?? 0) > 0);

    expect(repairing.length).toBeGreaterThan(5);
    for (const stage of repairing) {
      const backups = (stage.owns ?? []).filter((owned) => owned.includes(".pre-normalization."));
      // One stage had been patched by hand; the rest had no envelope at all.
      expect(backups.length, `${stage.id} owns no normalization backup`).toBeGreaterThan(0);
    }
  });
});
