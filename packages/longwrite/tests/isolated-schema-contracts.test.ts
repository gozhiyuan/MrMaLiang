import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createTaskWorkspace, destroyTaskWorkspace } from "malaclaw/dist/lib/workflow/task-workspace.js";
import { validateArtifactSchemas, clearSchemaCache } from "malaclaw/dist/lib/workflow/json-schema-validator.js";
import { compileModeToManifest } from "../src/lib/compiler.js";
import { loadMode } from "../src/lib/modes.js";
import { declaredOutputPaths, declaredOutputSchemaRefs } from "../src/workflow/base.js";
import { runInit } from "../src/commands/init.js";

/**
 * Output contracts have to hold where they are actually enforced.
 *
 * The engine validates a declared `schema_ref` from INSIDE the isolated task
 * workspace, which contains only what the unit declared it reads. A stage can
 * therefore declare a perfectly good contract, produce a perfectly good
 * artifact, and still fail — because the schema itself was never copied in.
 * That is what happened: `json_schema_broken: ENOENT …
 * schemas/source-packets.schema.json` on the compiled extraction stage, while
 * every unit test of the certification function passed.
 *
 * These tests materialize a real task workspace through MalaClaw's own
 * `createTaskWorkspace` and run its own validator inside it, so a contract
 * that only works in the canonical workspace fails here.
 */

const dirs: string[] = [];
afterEach(async () => { while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true }); });

type Stage = {
  id?: string; reads?: string[]; owns?: string[]; writes?: string[];
  outputs?: unknown; stages?: Stage[]; steps?: Stage[];
};

function flatten(stages: Stage[]): Stage[] {
  return stages.flatMap((stage) => [stage, ...flatten(stage.stages ?? []), ...flatten(stage.steps ?? [])]);
}

async function compiledStages(): Promise<Stage[]> {
  const mode = await loadMode("auto_research_agentic");
  const manifest = compileModeToManifest(mode, {
    projectId: "isolated-contracts", artifactType: "research_paper",
    topic: "memory architecture", researchProvider: "multi",
    researchPolicy: {
      targetCandidates: 240, queryBudget: 30, taxonomy: ["memory"],
      fulltextMaxSources: 40, allowPdfDownload: false, verificationMaxSources: 40,
      writingStrategy: "scaffold_then_revise", semanticScreenEnabled: true,
      outlineReviewEnabled: true, outlineReviewMaxRounds: 2, outlineApprovalMode: "auto",
      improvementMaxRounds: 2, workflowProfile: "deep",
    },
  } as never) as unknown as { workflow: { stages: Stage[] } };
  return flatten(manifest.workflow.stages);
}

/** A real initialized workspace, which is where the schemas get published. */
async function workspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "longwrite-isolated-"));
  dirs.push(dir);
  await runInit(dir, {
    mode: "auto_research_agentic", topic: "Memory architecture",
    researchProvider: "multi", taxonomy: ["memory architecture"],
  });
  return dir;
}

describe("schema contracts resolve inside the isolated task workspace", () => {
  it("declares the schema file as a read on every schema-contracted stage", async () => {
    const contracted = (await compiledStages())
      .filter((stage) => declaredOutputSchemaRefs(stage).length > 0);

    expect(contracted.length).toBeGreaterThan(0);
    for (const stage of contracted) {
      for (const ref of declaredOutputSchemaRefs(stage)) {
        expect(stage.reads ?? [], `${stage.id} does not read ${ref}`).toContain(ref);
      }
    }
  });

  it("validates a produced artifact inside the materialized workspace", async () => {
    clearSchemaCache();
    const canonical = await workspace();
    const stage = (await compiledStages()).find((item) => item.id === "source_evidence_extract")!;

    // Exactly what the engine would materialize for this unit.
    const task = await createTaskWorkspace(canonical, {
      unitKey: String(stage.id), reads: stage.reads ?? [],
      writes: stage.writes ?? [], owns: stage.owns ?? [],
    }, { invocationId: "test-invocation", snapshotId: "test-snapshot" });

    try {
      // The worker's output lands in the TASK workspace, not the canonical one.
      await fs.mkdir(path.join(task.root, "evidence"), { recursive: true });
      await fs.writeFile(path.join(task.root, "evidence", "source-packets.json"), JSON.stringify({
        version: 1,
        packets: [{
          source_id: "paper-a", recommended_depth: "B",
          claims: [{
            claim: "The method stores episodic traces for later retrieval.",
            supporting_excerpt: "Memory architecture stores episodic traces",
            locator: "opening", comparison_dimensions: [], limitations: [],
          }],
        }],
      }), "utf-8");

      const contracts = Object.fromEntries(
        (stage.outputs as Array<string | { path: string; schema_ref?: string }>)
          .flatMap((output) => typeof output === "string" || !output.schema_ref
            ? [] : [[output.path, { schema_ref: output.schema_ref }] as const]),
      );
      const findings = await validateArtifactSchemas(task.root, contracts, declaredOutputPaths(stage));

      // The reported failure was json_schema_broken: ENOENT on the schema.
      expect(findings.map((finding) => finding.code)).not.toContain("json_schema_broken");
      expect(findings).toEqual([]);
    } finally {
      await destroyTaskWorkspace(task);
    }
  });

  it("rejects a malformed artifact inside the workspace, rather than passing vacuously", async () => {
    clearSchemaCache();
    const canonical = await workspace();
    const stage = (await compiledStages()).find((item) => item.id === "source_evidence_extract")!;
    const task = await createTaskWorkspace(canonical, {
      unitKey: String(stage.id), reads: stage.reads ?? [],
      writes: stage.writes ?? [], owns: stage.owns ?? [],
    }, { invocationId: "test-invocation-2", snapshotId: "test-snapshot-2" });

    try {
      await fs.mkdir(path.join(task.root, "evidence"), { recursive: true });
      // Structurally wrong: `packets` must be an array of packet objects.
      await fs.writeFile(path.join(task.root, "evidence", "source-packets.json"),
        JSON.stringify({ version: 1, packets: "none" }), "utf-8");

      const findings = await validateArtifactSchemas(
        task.root,
        { "evidence/source-packets.json": { schema_ref: "schemas/source-packets.schema.json" } },
        ["evidence/source-packets.json"],
      );

      // A violation, NOT a broken-schema error: the schema was found and used.
      expect(findings.length).toBeGreaterThan(0);
      expect(findings.map((finding) => finding.code)).toContain("json_schema_violation");
      expect(findings.map((finding) => finding.code)).not.toContain("json_schema_broken");
    } finally {
      await destroyTaskWorkspace(task);
    }
  });

  it("fails loudly when the schema is absent, proving the check is real", async () => {
    clearSchemaCache();
    const canonical = await workspace();
    const stage = (await compiledStages()).find((item) => item.id === "source_evidence_extract")!;
    // Materialize WITHOUT the schema reads — the pre-fix declaration.
    const task = await createTaskWorkspace(canonical, {
      unitKey: String(stage.id),
      reads: (stage.reads ?? []).filter((read) => !read.startsWith("schemas/")),
      writes: stage.writes ?? [], owns: stage.owns ?? [],
    }, { invocationId: "test-invocation-3", snapshotId: "test-snapshot-3" });

    try {
      await fs.mkdir(path.join(task.root, "evidence"), { recursive: true });
      await fs.writeFile(path.join(task.root, "evidence", "source-packets.json"),
        JSON.stringify({ version: 1, packets: [] }), "utf-8");

      const findings = await validateArtifactSchemas(
        task.root,
        { "evidence/source-packets.json": { schema_ref: "schemas/source-packets.schema.json" } },
        ["evidence/source-packets.json"],
      );

      // This is the original defect, reproduced deliberately. If this ever
      // stops failing, the assertion above has stopped proving anything.
      expect(findings.map((finding) => finding.code)).toContain("json_schema_broken");
    } finally {
      await destroyTaskWorkspace(task);
    }
  });
});
