import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { parse, stringify } from "yaml";
import { createTaskWorkspace } from "malaclaw/dist/lib/workflow/task-workspace.js";
import { commitEffects, diffTaskWorkspace, validateDiff } from "malaclaw/dist/lib/workflow/effects.js";
import { runInit } from "../src/commands/init.js";
import { writeBrief, compileBriefBodies } from "../src/lib/brief/sync.js";
import { PaperBrief } from "../src/lib/brief/schema.js";
import { LongWriteProjectConfig, loadProjectConfig } from "../src/lib/project-config.js";
import { describePaperPolicy } from "../src/lib/paper-policy.js";
import { evaluateSurveyContract } from "../src/lib/research/survey-contract.js";
import { checkLiteratureQuality, validateResearchWorkspace, writeValidationReport } from "../src/lib/validation/research.js";
import { syncWorkspace } from "../src/lib/sync.js";
import { checkWorkspace } from "../src/commands/plan.js";
import { buildDiagnosisPacket } from "../src/lib/ops/diagnosis-packet.js";
import { CAPABILITY_TEMPLATES } from "../src/lib/registry/capabilities.js";
import { assessResearchWorkspace, writeResearchAssessment } from "../src/lib/ops/research-quality.js";
import { writeBibtex } from "../src/lib/research/bibtex.js";
import type { ClassifiedSource } from "../src/lib/research/types.js";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true }); });
async function workspace(profile: "general_paper" | "flagship_short_paper" = "general_paper") {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paper-policy-")); roots.push(root);
  await runInit(root, { mode: "auto_research_agentic", topic: "History of distributed systems", researchProvider: "multi", researchPaperProfile: profile });
  return root;
}
const outline = { sections: [
  { id: "section-01", title: "Historical foundations", keywords: ["history"] },
  { id: "section-02", title: "Design tradeoffs", keywords: ["tradeoffs"] },
  { id: "section-03", title: "Synthesis", keywords: ["synthesis"] },
] };

describe("explicit general paper policy", () => {
  it.each(["quick", "standard", "thorough"] as const)("compiles %s for multiple topics without importing flagship editorial quotas", async (effort) => {
    const root = await workspace();
    for (const topic of ["History of distributed systems", "Mathematical foundations of optimization", "Recent memory mechanisms for planning agents"]) {
      await writeBrief(root, PaperBrief.parse({ version: 1, topic, paper_profile: "general_paper", effort,
        budget: { max_recorded_tokens: 500_000, max_sources: 8 }, review: { outline_approval: "human" } }));
      const { bodies, plan } = await compileBriefBodies(root);
      const config = LongWriteProjectConfig.parse(parse(bodies["longwrite.yaml"]));
      expect(config.run_limits?.max_recorded_tokens).toBe(500_000);
      expect(config.research.semantic_screen.max_evidence_sources).toBeLessThanOrEqual(8);
      expect(config.research.source_policy.min_recent_ratio).toBe(0);
      expect(config.research.release_gates.min_cited_sources).toBe(1);
      expect(config.research.outline_review.approval_mode).toBe("human");
      expect(config.publication.min_pages).toBeUndefined();
      expect(plan.lines.join("\n")).toContain(describePaperPolicy(config).fingerprint);
    }
  });
  it("retains explicit overrides as requirements and pins their identity", async () => {
    const root = await workspace();
    const base = await loadProjectConfig(root);
    const changed = LongWriteProjectConfig.parse({ ...base, research: { ...base.research,
      release_gates: { ...base.research.release_gates, min_cited_sources: 12 } } });
    const a = describePaperPolicy(base), b = describePaperPolicy(changed);
    expect(a.fingerprint).not.toBe(b.fingerprint);
    expect(b.requirements).toContainEqual({ path: "research.release_gates.min_cited_sources", value: 12, class: "acceptance" });
    // Reorder root keys without dropping nested fields, unlike a replacer list.
    const ordered = Object.fromEntries(Object.entries(base).reverse()) as typeof base;
    expect(describePaperPolicy(ordered).fingerprint).toBe(a.fingerprint);
  });
  it("keeps existing flagship gates and reports scope/budget risks without rewriting them", async () => {
    const root = await workspace("flagship_short_paper");
    const config = await loadProjectConfig(root);
    expect(config.research.release_gates.min_cited_sources).toBe(30);
    expect(config.publication.min_pages).toBe(20);
    expect(config.research.corpus_gates.min_landmark_coverage_ratio).toBeGreaterThan(0);
    expect(checkLiteratureQuality([]).pass).toBe(false);
    const reduced = { ...config, research: { ...config.research, target_candidates: 1,
      semantic_screen: { ...config.research.semantic_screen, max_evidence_sources: 1 } } };
    const policy = describePaperPolicy(reduced);
    expect(policy.risks).toHaveLength(2);
    expect(reduced.research.release_gates.min_cited_sources).toBe(30);
  });
  it("supports question-driven structure but still rejects empty sections and broken chapter joins", async () => {
    const root = await workspace();
    await fs.writeFile(path.join(root, "outline.json"), JSON.stringify(outline));
    await fs.writeFile(path.join(root, "sources/classified_sources.jsonl"), "");
    const result = await evaluateSurveyContract(root);
    expect(result.report.pass).toBe(true);
    expect(result.report.advice?.some((item) => !item.pass)).toBe(true);
    expect(result.report.checks.map((item) => item.id)).toEqual(["section_evidence_requirements", "chapter_outline_identity"]);
    await fs.writeFile(path.join(root, "outline.json"), JSON.stringify({ sections: [] }));
    expect((await evaluateSurveyContract(root)).report.pass).toBe(false);
    await fs.mkdir(path.join(root, "chapters"), { recursive: true });
    await fs.writeFile(path.join(root, "chapters/section-01.md"), "# Existing accepted work\n");
    await fs.writeFile(path.join(root, "outline.json"), JSON.stringify(outline));
    const broken = await evaluateSurveyContract(root);
    expect(broken.report.checks.find((check) => check.id === "chapter_outline_identity")?.pass).toBe(false);
  });
  it("does not replace malformed policy configuration with advisory defaults", async () => {
    const root = await workspace();
    await fs.writeFile(path.join(root, "longwrite.yaml"), "research: invalid\n");
    await expect(evaluateSurveyContract(root)).rejects.toThrow();
  });
  it("does not inherit hidden two-source taxonomy quotas and retains explicit overrides", async () => {
    const root = await workspace();
    await fs.mkdir(path.join(root, "evidence"), { recursive: true });
    await fs.writeFile(path.join(root, "evidence/coverage.json"), JSON.stringify({ taxonomy: [
      { cell: "history", source_count: 1, direct_source_count: 1 },
    ] }));
    await fs.writeFile(path.join(root, "evidence/manifest.json"), "{}");
    let report = await validateResearchWorkspace(root);
    expect(report.checks.find((check) => check.id === "taxonomy_direct_evidence")?.pass).toBe(true);
    expect(report.checks.find((check) => check.id === "evidence_coverage")?.pass).toBe(true);
    const config = await loadProjectConfig(root);
    config.research.release_gates.min_cited_ab_sources_per_taxonomy_cell = 2;
    config.research.corpus_gates.min_sources_per_taxonomy_cell = 2;
    await fs.writeFile(path.join(root, "longwrite.yaml"), stringify(config));
    report = await validateResearchWorkspace(root);
    expect(report.checks.find((check) => check.id === "taxonomy_direct_evidence")?.pass).toBe(false);
    expect(report.checks.find((check) => check.id === "evidence_coverage")?.pass).toBe(false);
    config.research.paper_profile = "flagship_short_paper";
    config.research.release_gates.min_cited_ab_sources_per_taxonomy_cell = 0;
    config.research.corpus_gates.min_sources_per_taxonomy_cell = 0;
    await fs.writeFile(path.join(root, "longwrite.yaml"), stringify(config));
    report = await validateResearchWorkspace(root);
    expect(report.checks.find((check) => check.id === "taxonomy_direct_evidence")?.pass).toBe(false);
  });
  it("keeps false citations, missing evidence and missing releases blocking even with advisory quality", async () => {
    const root = await workspace();
    await fs.mkdir(path.join(root, "chapters"), { recursive: true });
    await fs.writeFile(path.join(root, "chapters/section-01.md"), "An unsupported assertion [source:invented:paragraph1].\n");
    const report = await validateResearchWorkspace(root, "2026-01-01T00:00:00.000Z");
    expect(report.pass).toBe(false);
    expect(report.checks.find((check) => check.id === "citation_markers_present")?.pass).toBe(false);
    expect(report.checks.find((check) => check.id === "literature_quality_score")?.pass).toBe(true);
    expect(report.advice).not.toHaveLength(0);
    await writeValidationReport(root, report);
    const release = JSON.parse(await fs.readFile(path.join(root, "reports/release-gates.json"), "utf-8"));
    expect(release.pass).toBe(false);
    expect(release.policy.fingerprint).toBe(report.policy?.fingerprint);
    expect(await fs.readFile(path.join(root, "reports/longwrite-validation.md"), "utf-8")).not.toContain("[object Object]");
  });
  it("executes the policy-sensitive operation inside the compiled isolation, commits and rematerializes it", async () => {
    const root = await workspace();
    await fs.writeFile(path.join(root, "outline.json"), JSON.stringify(outline));
    await fs.writeFile(path.join(root, "sources/classified_sources.jsonl"), "");
    const manifest = parse(await fs.readFile(path.join(root, "malaclaw.yaml"), "utf-8"));
    const flatten = (stages: any[]): any[] => stages.flatMap((stage) => [stage, ...flatten(stage.stages ?? []), ...flatten(stage.steps ?? [])]);
    const stage = flatten(manifest.workflow.stages).find((unit) => unit.command?.args?.includes("survey-contract"));
    expect(stage).toBeDefined();
    const unit = { ...stage, unitKey: stage.id };
    const task = await createTaskWorkspace(root, unit, { invocationId: "policy-1", snapshotId: "policy-1" }); roots.push(task.root);
    const { report } = await evaluateSurveyContract(task.root);
    expect(report.pass).toBe(true);
    const diff = await diffTaskWorkspace(task, unit);
    expect(validateDiff(diff, unit)).toBeNull();
    await commitEffects(root, task, diff);
    const next = await createTaskWorkspace(root, { unitKey: "next", reads: ["reports/survey-contract.json"], owns: [], writes: [] },
      { invocationId: "policy-2", snapshotId: "policy-2" }); roots.push(next.root);
    expect(JSON.parse(await fs.readFile(path.join(next.root, "reports/survey-contract.json"), "utf-8")).advice).toHaveLength(6);
  });
  it("surfaces only real capability strategies without granting new authority", async () => {
    const root = await workspace();
    const packet = await buildDiagnosisPacket(root, "an-unmet-objective");
    expect(packet.reachability.status).toBe("unknown");
    expect(packet.available_strategies?.map((item) => item.capability).sort()).toEqual([...CAPABILITY_TEMPLATES.keys()].sort());
    expect(packet.available_strategies?.find((item) => item.capability === "revise_sections")?.handles).toContainEqual({ kind: "chapter_prose", effect: "remove_unsupported_claim" });
  });
  it("retains allocation coverage inside isolated assessment instead of requiring unaccepted plan candidates", async () => {
    const root = await workspace();
    const sources: ClassifiedSource[] = ["accepted", "metadata-only"].map((id) => ({
      id, title: id, authors: ["Fixture"], year: 2025, venue: "Fixture journal",
      url: `https://example.test/${id}`, abstract: "Fixture", source: "crossref", topics: [],
      quality_score: 1, score_rationale: "fixture", citation_depth: "B", citation_depth_rationale: "fixture",
    }));
    await fs.mkdir(path.join(root, "chapters"), { recursive: true });
    await fs.mkdir(path.join(root, "evidence"), { recursive: true });
    await fs.writeFile(path.join(root, "chapters/introduction.md"), "Claim [source:accepted:p1].\n");
    await fs.writeFile(path.join(root, "sources/classified_sources.jsonl"), sources.map((source) => JSON.stringify(source)).join("\n"));
    await fs.writeFile(path.join(root, "sources/bibliography.bib"), writeBibtex(sources));
    await fs.writeFile(path.join(root, "sources/citation_plan.jsonl"), JSON.stringify({
      section_id: "introduction", source_ids: ["accepted", "metadata-only"],
    }));
    await fs.writeFile(path.join(root, "evidence/coverage.json"), JSON.stringify({ taxonomy: [] }));
    const manifest = parse(await fs.readFile(path.join(root, "malaclaw.yaml"), "utf8"));
    const stage = manifest.workflow.stages.find((unit: any) => unit.id === "assess");
    const unit = { ...stage, unitKey: "assess" };
    const task = await createTaskWorkspace(root, unit, { invocationId: "assess-1", snapshotId: "assess-1" }); roots.push(task.root);
    const assessment = await assessResearchWorkspace(task.root);
    expect(assessment.citationVerification.pass).toBe(true);
    await writeResearchAssessment(task.root, assessment);
    const diff = await diffTaskWorkspace(task, unit);
    expect(validateDiff(diff, unit)).toBeNull();
    await commitEffects(root, task, diff);
    expect(JSON.parse(await fs.readFile(path.join(root, "reports/research-assessment.json"), "utf8")).citationVerification.pass).toBe(true);
    await fs.writeFile(path.join(root, "evidence/manifest.json"), "{}");
    await fs.writeFile(path.join(root, "outline.json"), JSON.stringify({ sections: [{ id: "introduction" }] }));
    let report = await validateResearchWorkspace(root);
    expect(report.checks.find((check) => check.id === "citation_verification")?.pass).toBe(true);
    expect(report.checks.find((check) => check.id === "citation_plan_consistent")?.pass).toBe(true);
    await fs.writeFile(path.join(root, "chapters/introduction.md"), "Claim [source:invented:p1].\n");
    report = await validateResearchWorkspace(root);
    expect(report.checks.find((check) => check.id === "citation_verification")?.pass).toBe(false);
    expect(report.checks.find((check) => check.id === "citation_markers_present")?.pass).toBe(false);
    await fs.writeFile(path.join(root, "chapters/introduction.md"), "Claim [source:accepted:p1].\n");
    await fs.rm(path.join(root, "evidence/manifest.json"));
    report = await validateResearchWorkspace(root);
    expect(report.checks.find((check) => check.id === "citation_verification")?.pass).toBe(false);
    await fs.rm(path.join(task.root, "evidence/coverage.json"));
    expect((await assessResearchWorkspace(task.root)).citationVerification.pass).toBe(false);
  });
  it("detects drift after deliberate policy selection instead of silently downgrading a run", async () => {
    const root = await workspace("flagship_short_paper");
    await writeBrief(root, PaperBrief.parse({ version: 1, topic: "History of distributed systems", paper_profile: "general_paper" }));
    const result = await checkWorkspace(root);
    expect(result.synchronization.problems.length).toBeGreaterThan(0);
    await syncWorkspace(root);
    expect((await loadProjectConfig(root)).research.paper_profile).toBe("general_paper");
  });
  it("accepts the general policy through the public maliang CLI", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "public-paper-policy-")); roots.push(root);
    const project = path.join(root, "paper");
    const repo = path.resolve(import.meta.dirname, "../../..");
    execFileSync(process.execPath, [path.join(repo, "apps/maliang/dist/cli.js"), "init", project,
      "--template", "paper.survey", "--topic", "History of distributed systems", "--research-paper-profile", "general_paper"], { cwd: repo, timeout: 30_000 });
    expect((await loadProjectConfig(path.join(project, "writing"))).research.paper_profile).toBe("general_paper");
    const writing = path.join(project, "writing");
    const before = await fs.readFile(path.join(writing, "longwrite.yaml"), "utf8");
    const assessment = spawnSync(process.execPath, [path.join(repo, "apps/maliang/dist/cli.js"),
      "writing", "report", "evaluation", project], { cwd: repo, timeout: 30_000, encoding: "utf8" });
    expect(assessment.error).toBeUndefined();
    expect(assessment.status, assessment.stderr).toBe(1);
    expect(assessment.stdout, assessment.stderr).not.toBe("");
    const evaluation = JSON.parse(assessment.stdout);
    expect(evaluation.verdict).toBe("incomplete");
    expect(evaluation.policy_fingerprint).toBe(describePaperPolicy(await loadProjectConfig(writing)).fingerprint);
    expect(evaluation.execution.status).toBe("not_started");
    expect(await fs.readFile(path.join(writing, "longwrite.yaml"), "utf8")).toBe(before);
  });
});
