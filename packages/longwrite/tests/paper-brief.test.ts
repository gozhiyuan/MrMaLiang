import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { runInit } from "../src/commands/init.js";
import { PaperBrief, BRIEF_PATH } from "../src/lib/brief/schema.js";
import { compileBrief, deriveProjectId, resolveEffort, resolvePaperProfile, EFFORT_LIMITS } from "../src/lib/brief/compile.js";
import { compileBriefBodies, loadBrief, writeBrief } from "../src/lib/brief/sync.js";
import { findOwnershipConflicts } from "../src/lib/brief/ownership.js";
import { renderPlanSummary } from "../src/lib/brief/plan.js";
import { syncWorkspace } from "../src/lib/sync.js";
import { checkWorkspace } from "../src/commands/plan.js";

/**
 * The paper brief.
 *
 * A person should be able to start a valid survey project by saying what they
 * want written, without knowing what a stage, an effect declaration or a
 * workflow profile is — and without a preset being able to spend more than
 * they allowed.
 */

const dirs: string[] = [];
afterEach(async () => { while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true }); });

const brief = (over: Partial<PaperBrief> = {}): PaperBrief =>
  PaperBrief.parse({ version: 1, topic: "How retrieval-augmented agents maintain long-horizon memory", ...over });

async function workspace(over: Partial<PaperBrief> = {}): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "longwrite-brief-"));
  dirs.push(dir);
  await runInit(dir, {
    mode: "auto_research_agentic", topic: "Long-horizon agent memory",
    researchProvider: "multi", taxonomy: ["memory architecture"],
  });
  await writeBrief(dir, brief(over));
  return dir;
}

describe("paper brief schema", () => {
  it("needs only a topic", () => {
    const parsed = PaperBrief.parse({ version: 1, topic: "Long-horizon agent memory" });

    expect(parsed.kind).toBe("survey");
    expect(parsed.effort).toBe("standard");
    expect(parsed.review.outline_approval).toBe("auto");
    expect(parsed.evidence_domain).toBe("generic");
  });

  it("rejects a field it does not model rather than ignoring it", () => {
    // A silently dropped key is how a person believes they configured
    // something they did not. `advanced` is the deliberate escape hatch.
    expect(() => PaperBrief.parse({ version: 1, topic: "A topic", max_candidates: 900 })).toThrow();
    expect(PaperBrief.parse({ version: 1, topic: "A topic", advanced: { research: { query_budget: 4 } } }).advanced)
      .toEqual({ research: { query_budget: 4 } });
  });
});

describe("effort presets", () => {
  it("resolves each named preset into explicit limits", () => {
    for (const preset of ["quick", "standard", "thorough", "exhaustive"] as const) {
      const limits = resolveEffort(brief({ effort: preset }));
      expect(limits).toEqual(EFFORT_LIMITS[preset]);
      expect(limits.queryBudget).toBeGreaterThan(0);
    }
  });

  it("orders the presets monotonically, so a name means something", () => {
    const budgets = (["quick", "standard", "thorough", "exhaustive"] as const)
      .map((preset) => EFFORT_LIMITS[preset].maxRecordedTokens);
    expect(budgets).toEqual([...budgets].sort((a, b) => a - b));
  });

  it("never lets a preset expand a budget the author set", () => {
    // The whole point: "exhaustive" is a request for depth, not authorization
    // to spend more than was allowed.
    const limits = resolveEffort(brief({
      effort: "exhaustive",
      budget: { max_recorded_tokens: 2_000_000, max_sources: 8 },
    }));

    expect(limits.maxRecordedTokens).toBe(2_000_000);
    expect(limits.maxEvidenceSources).toBe(8);
    expect(limits.fulltextMaxSources).toBe(8);
    expect(limits.maxEvidenceSources).toBeLessThan(EFFORT_LIMITS.exhaustive.maxEvidenceSources);
  });

  it("does not let an explicit budget RAISE a smaller preset either", () => {
    const limits = resolveEffort(brief({ effort: "quick", budget: { max_recorded_tokens: 99_000_000 } }));

    expect(limits.maxRecordedTokens).toBe(EFFORT_LIMITS.quick.maxRecordedTokens);
  });
});

describe("brief compilation", () => {
  it("selects a repository-backed profile when repositories are supplied", () => {
    expect(resolvePaperProfile(brief())).toBe("flagship_short_paper");
    expect(resolvePaperProfile(brief({ materials: { references: [], documents: [], repositories: ["https://example.test/r"], results: [] } })))
      .toBe("flagship_short_github_paper");
    expect(resolvePaperProfile(brief({ length: { target_words: 40_000, formats: ["pdf"] } })))
      .toBe("flagship_long_paper");
  });

  it("derives a usable project id from the topic", () => {
    expect(deriveProjectId(brief())).toMatch(/^[a-z][a-z0-9-]*$/);
    // A topic starting with a digit still has to produce a legal id.
    expect(deriveProjectId(brief({ topic: "3D scene reconstruction" }))).toMatch(/^[a-z]/);
  });

  it("never silently selects the rehearsal provider for a real paper", () => {
    // `seed` builds a corpus from fixtures. Choosing it without being asked
    // would produce a paper that looks complete and cites nothing real.
    expect(compileBrief(brief()).scaffold.researchProvider).toBe("multi");
  });

  it("reports what it assumed and what it cannot do, instead of dropping it", () => {
    const compiled = compileBrief(brief({
      kind: "survey",
      materials: { references: [], documents: [], repositories: [], results: ["experiments/results.json"] },
    }));

    expect(compiled.unsupported.join(" ")).toContain("Results were supplied for a survey");
    expect(compiled.assumptions.join(" ")).toContain("No audience was given");
  });

  it("flags an empirical paper as not runnable until a bundle is imported", () => {
    const compiled = compileBrief(brief({ kind: "empirical" }));

    expect(compiled.unsupported.join(" ")).toContain("audited experiment bundle");
  });

  it("keeps the paper profile's release gates, which a second builder would drop", async () => {
    const dir = await workspace({ length: { target_words: 40_000, formats: ["pdf"] } });

    await syncWorkspace(dir, { force: true });
    const config = parseYaml(await fs.readFile(path.join(dir, "longwrite.yaml"), "utf-8")) as {
      research: { release_gates: { min_cited_sources: number }; corpus_gates: { min_core_sources: number } };
    };

    expect(config.research.release_gates.min_cited_sources).toBeGreaterThan(0);
    expect(config.research.corpus_gates.min_core_sources).toBeGreaterThan(0);
  });

  it("applies advanced overrides and says that it did", async () => {
    const dir = await workspace({ advanced: { research: { query_budget: 3 } } });

    await syncWorkspace(dir, { force: true });
    const config = parseYaml(await fs.readFile(path.join(dir, "longwrite.yaml"), "utf-8")) as {
      research: { query_budget: number };
    };

    expect(config.research.query_budget).toBe(3);
    expect((await compileBriefBodies(dir)).compiled.assumptions.join(" ")).toContain("Advanced overrides applied");
  });
});

describe("configuration ownership", () => {
  it("scaffolds a canonical brief that sync never rewrites", async () => {
    const dir = await workspace();
    const before = await fs.readFile(path.join(dir, BRIEF_PATH), "utf-8");

    await syncWorkspace(dir, { force: true });

    expect(await fs.readFile(path.join(dir, BRIEF_PATH), "utf-8")).toBe(before);
  });

  it("regenerates cleanly when nothing was touched", async () => {
    const dir = await workspace();

    const result = await syncWorkspace(dir);

    expect(result.conflicts).toEqual([]);
    expect(result.written).toContain("longwrite.yaml");
    expect(result.written).toContain("malaclaw.yaml");
  });

  it("refuses to overwrite a generated file that was edited by hand", async () => {
    const dir = await workspace();
    await syncWorkspace(dir, { force: true });
    const target = path.join(dir, "longwrite.yaml");
    const edited = `${await fs.readFile(target, "utf-8")}\n# a human wrote this\n`;
    await fs.writeFile(target, edited, "utf-8");

    const result = await syncWorkspace(dir);

    // Nothing written: a regeneration that silently discarded the edit is
    // exactly the behaviour being replaced.
    expect(result.written).toEqual([]);
    expect(result.conflicts.map((conflict) => conflict.reason)).toContain("edited_by_hand");
    expect(await fs.readFile(target, "utf-8")).toBe(edited);
  });

  it("discards the edit only when explicitly forced", async () => {
    const dir = await workspace();
    await syncWorkspace(dir, { force: true });
    const target = path.join(dir, "longwrite.yaml");
    await fs.writeFile(target, `${await fs.readFile(target, "utf-8")}\n# a human wrote this\n`, "utf-8");

    const result = await syncWorkspace(dir, { force: true });

    expect(result.conflicts).toEqual([]);
    expect(await fs.readFile(target, "utf-8")).not.toContain("a human wrote this");
  });

  it("keeps the author's notes through regeneration", async () => {
    const dir = await workspace({ notes: "Remember to contrast with the 2024 survey." });

    await syncWorkspace(dir, { force: true });

    expect(await fs.readFile(path.join(dir, "project_brief.md"), "utf-8"))
      .toContain("Remember to contrast with the 2024 survey.");
  });

  it("reports a generated file with no provenance rather than clobbering it", async () => {
    const dir = await workspace();
    // Hand-written, and NOT what the brief compiles to.
    await fs.writeFile(path.join(dir, "malaclaw.yaml"), "version: 1\n", "utf-8");

    const result = await syncWorkspace(dir);

    expect(result.written).toEqual([]);
    expect(result.conflicts.map((conflict) => conflict.reason)).toContain("not_generated");
  });

  it("adopts a file that already equals what regeneration produces", async () => {
    const dir = await workspace();
    await syncWorkspace(dir, { force: true });
    const { bodies } = await compileBriefBodies(dir);
    // Same bytes, no provenance header — what a sibling generator produces.
    await fs.writeFile(path.join(dir, "longwrite.yaml"), bodies["longwrite.yaml"]!, "utf-8");

    const conflicts = await findOwnershipConflicts(dir, bodies);

    // Nothing to lose, so nothing to warn about. A warning people learn to
    // force past is worse than no warning at all.
    expect(conflicts).toEqual([]);
  });
});

describe("plan summary", () => {
  it("explains the run in plain language without naming a stage", async () => {
    const dir = await workspace({
      audience: "ML researchers new to agent memory",
      contribution: "A comparative survey of memory architectures",
      effort: "quick",
    });
    const loaded = await loadBrief(dir);

    const summary = await renderPlanSummary(dir, loaded, compileBrief(loaded));
    const text = summary.lines.join("\n");

    expect(text).toContain("What will be produced");
    expect(text).toContain("Where the evidence comes from");
    expect(text).toContain("Experiments");
    expect(text).toContain("Review checkpoints");
    expect(text).toContain("Limits");
    expect(text).toContain("ML researchers new to agent memory");
    // The numbers shown are the ones that will actually apply.
    expect(text).toContain(String(EFFORT_LIMITS.quick.queryBudget));
    // No pipeline vocabulary: this is for someone approving a spend.
    expect(text).not.toMatch(/\b(stage|effect declaration|workflow profile|schema_ref)\b/);
    expect(text).toContain("has contacted a provider or spent anything");
  });

  it("says plainly that a survey runs no experiments", async () => {
    const dir = await workspace();
    const loaded = await loadBrief(dir);

    const summary = await renderPlanSummary(dir, loaded, compileBrief(loaded));

    expect(summary.lines.join("\n")).toContain("no experiments are run");
  });

  it("reports a supplied document that is not present", async () => {
    const dir = await workspace({
      materials: { references: [], documents: ["references/missing.md"], repositories: [], results: [] },
    });
    const loaded = await loadBrief(dir);

    const summary = await renderPlanSummary(dir, loaded, compileBrief(loaded));

    expect(summary.missingPrerequisites.join(" ")).toContain("references/missing.md");
  });
});

describe("no-spend validation", () => {
  it("passes a freshly created brief-driven workspace", async () => {
    const dir = await workspace();
    await syncWorkspace(dir, { force: true });

    const result = await checkWorkspace(dir);

    expect(result.problems).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.notes.join(" ")).toContain("Every declared workflow dependency has a producer");
  });

  it("names the field when the brief is invalid", async () => {
    const dir = await workspace();
    await fs.writeFile(path.join(dir, BRIEF_PATH), "version: 1\ntopic: ok\neffort: enormous\n", "utf-8");

    const result = await checkWorkspace(dir);

    expect(result.ok).toBe(false);
    expect(result.problems.join("\n")).toContain("effort");
  });

  it("reports an unrunnable empirical project without pretending otherwise", async () => {
    const dir = await workspace({ kind: "empirical" });

    const result = await checkWorkspace(dir);

    expect(result.problems.join(" ")).toContain("audited experiment bundle");
  });
});

describe("scope of brief-driven configuration", () => {
  it("does not make an empirical workspace brief-driven", async () => {
    // `maliang` authors an empirical project's configuration after
    // scaffolding — it pins an experiment manifest and codebase/input ids
    // the brief does not model. A brief there would be a second source of
    // truth that discards those pins on the next regeneration, which is how
    // four handoff e2e tests started refusing to sync.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "longwrite-empirical-"));
    dirs.push(dir);
    await runInit(dir, {
      mode: "auto_research_agentic", topic: "Audited handoff",
      researchProvider: "multi", researchPaperKind: "empirical",
      taxonomy: ["memory architecture"],
    });

    await expect(fs.access(path.join(dir, BRIEF_PATH))).rejects.toMatchObject({ code: "ENOENT" });

    // And sync still works from longwrite.yaml, as it always did.
    const result = await syncWorkspace(dir, { force: true });
    expect(result.conflicts).toEqual([]);
    expect(result.written).toContain("malaclaw.yaml");
    expect(result.plan).toBeUndefined();
  });

  it("makes a survey workspace brief-driven", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "longwrite-survey-"));
    dirs.push(dir);
    await runInit(dir, {
      mode: "auto_research_agentic", topic: "Long-horizon agent memory",
      researchProvider: "multi", researchPaperKind: "survey",
      taxonomy: ["memory architecture"],
    });

    await expect(fs.access(path.join(dir, BRIEF_PATH))).resolves.toBeUndefined();
    expect((await syncWorkspace(dir)).plan).toBeDefined();
  });
});
