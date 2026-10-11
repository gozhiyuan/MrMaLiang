import { writeClaimJudgmentBinding } from "../src/lib/ops/claim-binding.js";
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { toJsonl } from "../src/lib/research/jsonl.js";
import { bibtexKey } from "../src/lib/research/bibtex.js";
import type { CitationPlanEntry, ClassifiedSource } from "../src/lib/research/types.js";
import {
  validateResearchWorkspace,
  validationReportToMarkdown,
  writeValidationReport,
} from "../src/lib/validation/research.js";

const tempDirs: string[] = [];

async function makeWorkspace(files: Record<string, string | Buffer>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "longwrite-validation-"));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content);
  }
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
});

/** Claim review is required for release: a double-reviewed sample of the
 * chapter's cited claim, bound as the judge's accepted task binds it. */
async function withBoundClaimReview(ws: string, claim = "Grounded research agents cite source records"): Promise<string> {
  const judged = (reviewer: string) => JSON.stringify({ sample_id: "claim-001", reviewer_id: reviewer,
    source_id: "source-1", chapter: "chapters/section-1.md", claim, evidence_ref: "source-1:p1", verdict: "entailed" });
  await fs.mkdir(path.join(ws, "reviews"), { recursive: true });
  await fs.mkdir(path.join(ws, "evidence"), { recursive: true });
  await fs.writeFile(path.join(ws, "evidence", "citation-ledger.jsonl"), `${JSON.stringify({ source_id: "source-1" })}\n${JSON.stringify({ source_id: "source-2" })}\n`);
  await fs.writeFile(path.join(ws, "reviews", "claim-judgments.jsonl"), `${judged("reviewer_a")}\n${judged("reviewer_b")}\n`);
  await writeClaimJudgmentBinding(ws);
  return ws;
}

const sources: ClassifiedSource[] = [
  {
    id: "source-1",
    title: "Grounded Research Agents",
    authors: ["Ada Lovelace"],
    year: 2026,
    venue: "LongWrite Test",
    url: "https://example.org/source-1",
    abstract: "Research agents should cite their sources.",
    source: "seed",
    topics: ["research", "agents"],
    quality_score: 0.9,
    score_rationale: "Test source.",
    citation_depth: "A",
    citation_depth_rationale: "Primary test source.",
  },
  {
    id: "source-2",
    title: "Workflow Validation",
    authors: ["Grace Hopper"],
    year: 2025,
    venue: "LongWrite Test",
    url: "https://example.org/source-2",
    abstract: "Workflow outputs need deterministic validation.",
    source: "seed",
    topics: ["workflow", "validation"],
    quality_score: 0.82,
    score_rationale: "Test source.",
    citation_depth: "A",
    citation_depth_rationale: "Primary test source.",
  },
];

const citationPlan: CitationPlanEntry[] = [
  {
    section_id: "section-1",
    section_title: "Background",
    source_ids: ["source-1", "source-2"],
  },
];

function validFiles(): Record<string, string | Buffer> {
  return {
    "sources/classified_sources.jsonl": toJsonl(sources),
    "sources/citation_plan.jsonl": toJsonl(citationPlan),
    "sources/bibliography.bib":
      `@misc{${bibtexKey(sources[0]!)},\n  title = {Grounded Research Agents}\n}\n\n` +
      `@misc{${bibtexKey(sources[1]!)},\n  title = {Workflow Validation}\n}\n`,
    "chapters/section-1.md":
      "# Background\n\nGrounded research agents cite source records [source:source-1] and validators [source:source-2].\n",
    "build/manuscript.pdf": Buffer.from("not really a pdf, but non-empty for validator tests"),
  };
}

describe("research workspace validation", () => {
  it("passes a workspace with citations, source coverage, bibliography, and build artifact", async () => {
    const ws = await withBoundClaimReview(await makeWorkspace(validFiles()));
    const report = await validateResearchWorkspace(ws);
    expect(report.pass).toBe(true);
    expect(report.checks.map((check) => check.id)).toEqual([
      "research_artifacts_present",
      "citation_markers_present",
      "citation_plan_consistent",
      "source_coverage",
      "bibliography_consistent",
      "literature_quality_score",
      "prose_redundancy",
      "research_policy",
      "cited_literature_release_gates",
      "citation_url_liveness",
      "codebase_evidence",
      "taxonomy_direct_evidence",
      "target_length",
      "review_target",
      "empirical_experiment",
        "claim_support",
      "claim_contradictions",
      "landmark_coverage",
      "landmark_citation_coverage",
      "full_research_contracts",
      "publication_artifact_contract",
      "manuscript_build",
      "citation_verification",
    ]);
    expect(validationReportToMarkdown(report)).toContain("Status: pass");
  });

  it("reports missing citation markers and unknown source ids", async () => {
    const files = validFiles();
    files["chapters/section-1.md"] = "# Background\n\nUnsupported claim [source:missing-source].\n";
    const ws = await makeWorkspace(files);
    const report = await validateResearchWorkspace(ws);
    expect(report.pass).toBe(false);
    expect(report.checks.flatMap((check) => [...check.findings.map((f) => f.diagnostic), ...(check.diagnostic ? [check.diagnostic] : [])])).toEqual(expect.arrayContaining([
      expect.stringContaining("unknown source id \"missing-source\""),
      expect.stringContaining("does not cite any planned source"),
    ]));
  });

  it("accepts evidence-chunk citation locators as citations to their base source", async () => {
    const files = validFiles();
    files["chapters/section-1.md"] = "# Background\n\nGrounded claim [source:source-1:p12] and supporting context [source:source-2].\n";
    const ws = await withBoundClaimReview(await makeWorkspace(files), "Grounded claim and supporting context");
    const report = await validateResearchWorkspace(ws);
    expect(report.pass).toBe(true);
  });

  it("validates GitHub-discovered codebase markers against the shared pinned manifest", async () => {
    const files = validFiles();
    files["longwrite.yaml"] = [
      "version: 1", "project:", "  id: repo-paper", "  artifact_type: research_paper", "  mode: auto_research_agentic",
      "research:", "  paper_profile: flagship_long_github_paper", "  codebase_discovery:", "    enabled: true", "",
    ].join("\n");
    files["codebases/manifest.json"] = JSON.stringify({
      version: 1,
      codebases: [{ version: 1, id: "github-101", source: "https://github.com/org/repo.git", requested_ref: "main", resolved_commit: "a".repeat(40), title: "org/repo", role: "primary_artifact", snapshot_path: "codebases/github-101/snapshot", files: [], generated_at: "2026-07-19T00:00:00.000Z" }],
    });
    files["evidence/codebase-chunks.jsonl"] = `${JSON.stringify({ id: "repo", codebase_id: "github-101", path: "README.md", start_line: 1, end_line: 2, text: "repository evidence" })}\n`;
    files["evidence/codebase-comparison.json"] = JSON.stringify({
      version: 1, codebases: [{ codebase_id: "github-101", purpose: "This repository provides the primary software artifact.", architecture_summary: "The README documents a bounded repository architecture surface.", license: null, extension_points: [], limitations: [], locators: ["[codebase:github-101:README.md#L1-L2]"] }], comparisons: [],
    });
    files["chapters/section-1.md"] += "\nRepository evidence [codebase:github-101:README.md#L1-L2], with invalid evidence [codebase:unknown-repo:README.md#L1-L2].\n";
    const ws = await makeWorkspace(files);
    const report = await validateResearchWorkspace(ws);
    const codebase = report.checks.find((check) => check.id === "codebase_evidence");
    expect(codebase?.pass).toBe(false);
    expect(codebase?.findings.map((finding) => finding.diagnostic))
      .toEqual(expect.arrayContaining([expect.stringContaining('unknown codebase id "unknown-repo"')]));
  });

  it("requires a full research release to reach 80% of its configured word target", async () => {
    const files = validFiles();
    files["longwrite.yaml"] = [
      "version: 1",
      "project:",
      "  id: paper",
      "  artifact_type: research_paper",
      "  mode: auto_research_agentic",
      "writing:",
      "  target_length_words: 1000",
      "",
    ].join("\n");
    const ws = await makeWorkspace(files);
    const report = await validateResearchWorkspace(ws);
    const length = report.checks.find((check) => check.id === "target_length");
    expect(length?.pass).toBe(false);
    expect(length?.findings.map((finding) => finding.diagnostic))
      .toEqual([expect.stringContaining("full-release minimum 800")]);
    // An under-length manuscript must be expandable, not only trimmable.
    expect(length?.findings[0].required_effect).toBe("expand_argument");
  });

  it("gates cited sources, accepted venues, and per-section citation depth separately from corpus breadth", async () => {
    const files = validFiles();
    files["longwrite.yaml"] = [
      "version: 1",
      "project:",
      "  id: paper",
      "  artifact_type: research_paper",
      "  mode: auto_research_agentic",
      "research:",
      "  provider: multi",
      "  release_gates:",
      "    min_cited_sources: 3",
      "    min_accepted_cited_ratio: 0.75",
      "    min_citation_depths_per_section:",
      "      A: 1",
      "      B: 1",
      "      C: 0",
      "",
    ].join("\n");
    const ws = await makeWorkspace(files);
    const report = await validateResearchWorkspace(ws);
    const cited = report.checks.find((check) => check.id === "cited_literature_release_gates");
    expect(cited?.pass).toBe(false);
    expect(cited?.findings.map((finding) => finding.diagnostic))
      .toEqual(expect.arrayContaining([
        expect.stringContaining("cited sources 2 is below configured minimum 3"),
        expect.stringContaining("accepted cited-source ratio"),
        expect.stringContaining("has 0 B-depth cited sources"),
      ]));
  });

  it("writes JSON and Markdown reports", async () => {
    const ws = await makeWorkspace(validFiles());
    const report = await validateResearchWorkspace(ws);
    const written = await writeValidationReport(ws, report);
    expect(written).toEqual(["reports/longwrite-validation.json", "reports/longwrite-validation.md", "reports/release-gates.json"]);
    expect(await fs.readFile(path.join(ws, "reports/longwrite-validation.md"), "utf-8"))
      .toContain("LongWrite Validation Report");
    const gates = JSON.parse(await fs.readFile(path.join(ws, "reports/release-gates.json"), "utf-8"));
    expect(gates).toMatchObject({
      version: 1,
      pass: report.pass,
      summary: { total: report.checks.length },
    });
    expect(gates.gates.map((gate: { id: string }) => gate.id)).toEqual(report.checks.map((check) => check.id));
  });
});
