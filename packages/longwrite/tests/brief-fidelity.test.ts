import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PaperBrief, BRIEF_PATH } from "../src/lib/brief/schema.js";
import { applyAdvancedOverrides, applyDerivedDefaults, compileBrief } from "../src/lib/brief/compile.js";
import { findBudgetViolations } from "../src/lib/brief/budget-guard.js";
import { briefFromScaffoldOptions } from "../src/lib/brief/from-init.js";
import { assertWorkspaceSynchronized } from "../src/commands/run.js";
import { compileBriefBodies, loadBrief, writeBrief } from "../src/lib/brief/sync.js";
import { buildProjectConfigDocument, type ScaffoldOptions } from "../src/lib/scaffold.js";
import { LongWriteProjectConfig } from "../src/lib/project-config.js";
import { loadMode } from "../src/lib/modes.js";
import { runInit } from "../src/commands/init.js";
import { syncWorkspace } from "../src/lib/sync.js";
import { checkWorkspace } from "../src/commands/plan.js";

/**
 * Does the brief actually decide the run?
 *
 * The first version of the brief compiled a plausible-looking preview and a
 * configuration that disagreed with it. Every test here compares what the
 * brief ASKS FOR against what the workspace will actually execute — not
 * against the preview, which was the thing that lied.
 */

const dirs: string[] = [];
afterEach(async () => { while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true }); });

const brief = (over: Partial<PaperBrief> = {}): PaperBrief =>
  PaperBrief.parse({ version: 1, topic: "Long-horizon agent memory", ...over });

/** The configuration a brief actually produces, overrides included. */
async function effectiveConfig(value: PaperBrief): Promise<LongWriteProjectConfig> {
  const mode = await loadMode("auto_research_agentic");
  const document = await buildProjectConfigDocument({
    ...compileBrief(value).scaffold, mode, targetDir: "/tmp/brief-fidelity",
  });
  return LongWriteProjectConfig.parse(applyAdvancedOverrides(
    applyDerivedDefaults(document, value),
    value.advanced,
  ));
}

describe("brief preferences reach the executable configuration", () => {
  it("carries every resolved policy, not just the ones the preview mentions", async () => {
    const config = await effectiveConfig(brief({
      effort: "quick",
      budget: { max_sources: 8 },
      review: { outline_approval: "human", cadence: "manual" },
      evidence_domain: "system_improvement",
    }));

    // Each of these compiled to a paper-profile default while the preview
    // described what had been asked for.
    expect(config.research.outline_review.approval_mode).toBe("human");
    expect(config.research.fulltext.max_core_sources).toBe(8);
    expect(config.research.semantic_screen.max_evidence_sources).toBe(8);
    expect(config.research.quality_control.max_improvement_rounds).toBe(1);
    expect(config.research.evidence_domain).toBe("system_improvement");
  });

  it("keeps the profile default for anything the brief did not resolve", async () => {
    const config = await effectiveConfig(brief());

    expect(config.research.corpus_gates.min_core_sources).toBeGreaterThan(0);
    expect(config.research.release_gates.min_cited_sources).toBeGreaterThan(0);
  });

  it("describes the compiled configuration, not the brief's intent", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "longwrite-preview-"));
    dirs.push(dir);
    await runInit(dir, { mode: "auto_research_agentic", topic: "Long-horizon agent memory", researchProvider: "multi" });
    await writeBrief(dir, brief({
      effort: "quick",
      // An override the preview used to ignore entirely.
      advanced: { research: { query_budget: 3 } },
    }));

    const { plan } = await compileBriefBodies(dir);

    expect(plan.lines.join("\n")).toContain("up to 3 queries");
  });
});

describe("hard ceilings survive the escape hatch", () => {
  it("refuses an override that exceeds a stated budget", async () => {
    const value = brief({
      budget: { max_recorded_tokens: 100_000 },
      advanced: { run_limits: { max_recorded_tokens: 9_000_000 } },
    });

    const violations = findBudgetViolations(value, await effectiveConfig(value) as never);

    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain("above the budget.max_recorded_tokens of 100,000");
  });

  it("refuses an override that exceeds a stated source cap", async () => {
    const value = brief({
      budget: { max_sources: 5 },
      advanced: { research: { fulltext: { max_core_sources: 90 } } },
    });

    expect(findBudgetViolations(value, await effectiveConfig(value) as never).join(" "))
      .toContain("budget.max_sources");
  });

  it("allows an override where the author stated no ceiling", async () => {
    const value = brief({ advanced: { run_limits: { max_recorded_tokens: 9_000_000 } } });

    expect(findBudgetViolations(value, await effectiveConfig(value) as never)).toEqual([]);
  });

  it("blocks sync and check, not just the guard function", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "longwrite-ceiling-"));
    dirs.push(dir);
    await runInit(dir, { mode: "auto_research_agentic", topic: "Long-horizon agent memory", researchProvider: "multi" });
    await writeBrief(dir, brief({
      budget: { max_recorded_tokens: 100_000 },
      advanced: { run_limits: { max_recorded_tokens: 9_000_000 } },
    }));

    await expect(syncWorkspace(dir, { force: true })).rejects.toThrow(/contradicts its own budget/);
    const checked = await checkWorkspace(dir);
    expect(checked.ok).toBe(false);
    expect(checked.problems.join(" ")).toContain("budget.max_recorded_tokens");
  });
});

describe("page floor and page ceiling are different requests", () => {
  it("compiles a minimum as a minimum", async () => {
    const config = await effectiveConfig(brief({ length: { min_pages: 10, formats: ["pdf"] } }));

    expect(config.publication.min_pages).toBe(10);
    // A ten-page FLOOR must not arrive as a ten-page limit.
    expect(config.publication.page_limit).toBeUndefined();
  });

  it("compiles a maximum as a maximum", async () => {
    const config = await effectiveConfig(brief({ length: { max_pages: 8, formats: ["pdf"] } }));

    expect(config.publication.page_limit).toBe(8);
  });

  it("refuses a floor above its ceiling instead of picking one", () => {
    const compiled = compileBrief(brief({ length: { min_pages: 20, max_pages: 8, formats: ["pdf"] } }));

    expect(compiled.unsupported.join(" ")).toContain("cannot be both longer than and shorter than");
  });

  it("rejects an inherited floor above an explicit ceiling after merge", async () => {
    const value = brief({ length: { max_pages: 8, formats: ["pdf"] } });
    const config = await effectiveConfig(value);
    expect(config.publication.min_pages).toBeGreaterThan(8);
    expect(config.publication.page_limit).toBe(8);

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "longwrite-page-constraints-"));
    dirs.push(dir);
    await runInit(dir, { mode: "auto_research_agentic", topic: "Long-horizon agent memory", researchProvider: "multi" });
    await writeBrief(dir, value);

    await expect(syncWorkspace(dir, { force: true })).rejects.toThrow(/contradictory publication constraints/);
    const checked = await checkWorkspace(dir);
    expect(checked.ok).toBe(false);
    expect(checked.problems.join(" ")).toContain("publication.min_pages");
  });
});

describe("init to brief round trip", () => {
  const cases: Array<[string, Partial<ScaffoldOptions>]> = [
    ["explicit provider and profile", {
      projectId: "my-explicit-id", researchProvider: "seed",
      researchPaperProfile: "flagship_long_paper", researchQueryBudget: 7, researchTargetCandidates: 55,
    }],
    ["pinned repository revision", {
      projectId: "repo-study", researchPaperProfile: "flagship_long_github_paper",
      codebases: [{ id: "r1", source: "https://example.test/r", ref: "abc123def", role: "primary_artifact" }],
    }],
    ["explicit run limits", {
      projectId: "bounded", runLimits: { max_recorded_tokens: 250_000, max_unit_minutes: 9, on_limit: "pause" },
    }],
    ["language, audience and formats", {
      projectId: "styled", language: "zh", audience: "practitioners", outputFormats: ["markdown", "pdf"],
      targetLengthWords: 9_000,
    }],
  ];

  for (const [name, overrides] of cases) {
    it(`preserves the effective configuration: ${name}`, async () => {
      const mode = await loadMode("auto_research_agentic");
      const opts: ScaffoldOptions = {
        mode, targetDir: "/tmp/round-trip", projectId: "base",
        topic: "Long-horizon agent memory", taxonomy: ["memory"], ...overrides,
      };

      const derived = await briefFromScaffoldOptions(opts);
      const fromInit = LongWriteProjectConfig.parse(await buildProjectConfigDocument(opts));
      const fromBrief = await effectiveConfig(derived);

      // `run_limits` is the one deliberate difference: a ceiling init did
      // not set gets the effort preset's. Everything else must be identical.
      const { run_limits: initLimits, ...initRest } = fromInit;
      const { run_limits: briefLimits, ...briefRest } = fromBrief;
      expect(briefRest).toEqual(initRest);

      // Every ceiling init DID state is preserved exactly...
      for (const key of ["max_recorded_tokens", "max_unit_minutes", "max_active_run_minutes"] as const) {
        if (initLimits?.[key] !== undefined) expect(briefLimits?.[key]).toBe(initLimits[key]);
        // ...and every ceiling it omitted is both applied and STATED, so no
        // limit is in force that the brief does not name.
        else expect(briefLimits?.[key]).toBe(derived.budget[key]);
      }
    });
  }

  it("states the ceiling it introduces rather than applying it silently", async () => {
    const mode = await loadMode("auto_research_agentic");
    const derived = await briefFromScaffoldOptions({
      mode, targetDir: "/tmp/round-trip", projectId: "unbounded",
      topic: "Long-horizon agent memory", researchTargetCandidates: 55,
    });

    // The number that will apply is in the file the author reads.
    expect(derived.budget.max_recorded_tokens).toBeGreaterThan(0);
    expect((await effectiveConfig(derived)).run_limits?.max_recorded_tokens)
      .toBe(derived.budget.max_recorded_tokens);
  });

  it("survives a real init followed by a sync with nothing edited", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "longwrite-roundtrip-"));
    dirs.push(dir);
    await runInit(dir, {
      mode: "auto_research_agentic", topic: "Long-horizon agent memory",
      researchProvider: "seed", researchPaperProfile: "flagship_long_paper",
      researchQueryBudget: "7", taxonomy: ["memory architecture"],
    });
    const before = JSON.parse(JSON.stringify(
      LongWriteProjectConfig.parse((await import("yaml")).parse(await fs.readFile(path.join(dir, "longwrite.yaml"), "utf-8"))),
    ));

    // Nobody touched the brief; sync must not change the project.
    const result = await syncWorkspace(dir);
    const after = JSON.parse(JSON.stringify(
      LongWriteProjectConfig.parse((await import("yaml")).parse(await fs.readFile(path.join(dir, "longwrite.yaml"), "utf-8"))),
    ));

    expect(result.conflicts).toEqual([]);
    expect(after.project.id).toBe(before.project.id);
    expect(after.research.provider).toBe("seed");
    expect(after.research.paper_profile).toBe("flagship_long_paper");
    expect(after.research.query_budget).toBe(7);
    expect(after).toEqual(before);
    await expect(fs.access(path.join(dir, BRIEF_PATH))).resolves.toBeUndefined();
  });

  it("is synchronized before its first public run", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "longwrite-fresh-init-"));
    dirs.push(dir);
    await runInit(dir, {
      mode: "auto_research_agentic", topic: "Fresh workspace synchronization",
      researchProvider: "seed", researchPaperProfile: "flagship_short_paper",
      researchWorkflowProfile: "fast", targetLengthWords: "1200",
      maxUnitMinutes: "5", maxActiveRunMinutes: "30",
    });

    // A seed workspace remains ineligible as a *live* paper, but its derived
    // files must already match the brief so the supported public dry-run path
    // is not rejected before the engine starts.
    await expect(assertWorkspaceSynchronized(dir)).resolves.toBeUndefined();

    const manifest = (await import("yaml")).parse(await fs.readFile(path.join(dir, "malaclaw.yaml"), "utf-8")) as {
      workflow: { stages: Array<{ id: string; enabled?: boolean; disabled_reason?: string }>; external_inputs?: string[] };
    };
    expect(manifest.workflow.stages.find((stage) => stage.id === "intake")).toMatchObject({
      enabled: false,
      disabled_reason: expect.stringContaining("brief-driven"),
    });
    expect(manifest.workflow).toMatchObject({ external_inputs: ["project_brief.md"] });
  });

  it("lets an edited brief replace derived initialization defaults", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "longwrite-init-edit-sync-"));
    dirs.push(dir);
    await runInit(dir, {
      mode: "auto_research_agentic", topic: "Long-horizon agent memory", researchProvider: "multi",
    });

    const initial = await loadBrief(dir);
    // Defaults selected by the long-paper profile are not preservation
    // overrides. If they were, this edit would appear to sync while keeping
    // 24,000 words and 50 queries from `advanced`.
    expect(initial.advanced.writing).toBeUndefined();
    expect(initial.advanced.research).toBeUndefined();
    await writeBrief(dir, PaperBrief.parse({
      ...initial,
      effort: "quick",
      length: { ...initial.length, target_words: 5_000 },
    }));

    const result = await syncWorkspace(dir);
    expect(result.conflicts).toEqual([]);
    const config = LongWriteProjectConfig.parse((await import("yaml")).parse(
      await fs.readFile(path.join(dir, "longwrite.yaml"), "utf-8"),
    ));
    expect(config.writing.target_length_words).toBe(5_000);
    expect(config.research.target_candidates).toBe(60);
    expect(config.research.query_budget).toBe(10);
  });
});
