import { parse } from "yaml";
import { workflowShapeDigest } from "../src/lib/qualification/workflow-shape.js";
// @ts-expect-error -- plain ESM qualification script shared with the ledger.
import * as candidate from "../../../scripts/candidate-workflow.mjs";
import { afterAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * First boundary of the offline live-shaped acceptance fixture.
 *
 * This deliberately goes through the public `maliang` command, not an
 * in-process provider mock or the seed provider.  The preload replaces all
 * five live literature APIs and every full-text URL, so a test failure cannot
 * be hidden by a successful request to the real internet.
 */
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const maliang = path.join(repoRoot, "apps", "maliang", "dist", "cli.js");
const preload = path.join(repoRoot, "packages", "longwrite", "tests", "fixtures", "live-provider-fetch.mjs");
const root = path.join(os.tmpdir(), `maliang-live-provider-${Date.now()}`);

afterAll(async () => { if (!process.env.KEEP_WS) await fs.rm(root, { recursive: true, force: true }); });

function command(args: string[]): Buffer {
  return execFileSync(process.execPath, [maliang, ...args], {
    cwd: repoRoot,
    // NODE_OPTIONS parses whitespace before Node sees the path, so an
    // absolute filesystem path is not safe in a repository whose parent
    // directory contains a space.  A file URL is one argument and preserves
    // the intended preload exactly.
    env: { ...process.env, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` },
    stdio: "pipe",
    // This is intentionally a complete engine run (including rendering and
    // quality-loop repairs), not a unit-sized subprocess.  Keep its timeout
    // finite but above the longest bounded acceptance path.
    timeout: 600_000,
  });
}

function failedCommand(args: string[]): string {
  try {
    command(args);
  } catch (error) {
    const value = error as { stderr?: Buffer | string; stdout?: Buffer | string; message: string };
    return [value.message, value.stdout?.toString(), value.stderr?.toString()].filter(Boolean).join("\n");
  }
  throw new Error(`expected public maliang command to stop: ${args.join(" ")}`);
}

type FlowState = {
  status?: string;
  units?: Record<string, { status?: string; lastError?: string }>;
  pendingApprovals?: Array<{ stageId?: string }>;
};

describe("offline live-provider boundary", () => {
  it("retrieves a multi-provider corpus through the public Maliang command without network access", async () => {
    const workspace = path.join(root, "paper");
    command([
      "init", workspace, "--template", "paper.survey",
      "--topic", "A survey of memory architectures for planning agents",
      "--research-paper-profile", "flagship_short_paper",
      "--", "--research-provider", "multi", "--research-workflow-profile", "fast",
      "--research-target-candidates", "120", "--research-query-budget", "1",
      "--research-writing-strategy", "scaffold_then_revise", "--target-length-words", "8000",
      "--taxonomy", "memory architecture",
    ]);

    // This is the same public proxy an operator uses.  It invokes LongWrite's
    // real recall pipeline, provider fan-out, merge/deduplication and report
    // writing; only HTTP has been replaced by deterministic fixtures.
    command(["writing", "research", "recall", workspace, "--topic", "memory architectures planning agents", "--provider", "multi", "--target-candidates", "120", "--query-budget", "1"]);

    const records = (await fs.readFile(path.join(workspace, "writing", "sources", "deduped_sources.jsonl"), "utf-8"))
      .trim().split("\n").map((line) => JSON.parse(line) as { source: string; url: string });
    // This is a public-command assertion of the corpus ceiling, not an
    // in-process provider mock: every fixture provider offers 32 records, so
    // the historical per-provider fan-out returned 160 for this 120-source
    // request. The adapter must reserve and enforce one shared budget.
    expect(records).toHaveLength(120);
    expect(new Set(records.map((record) => record.source))).toEqual(new Set([
      "arxiv", "semantic_scholar", "openalex", "dblp", "crossref",
    ]));
    expect(records.every((record) => record.url.startsWith("https://fixture.paper/") || record.source === "arxiv")).toBe(true);

    // `fulltext` deliberately remains in the engine-shaped fixture below:
    // it must follow classification and semantic selection, rather than a
    // hand-arranged direct command sequence that skips those dependencies.
  }, 180_000);

  it.each(["flagship_short_paper", "general_paper"])("repairs invalid model gates and completes the real %s engine topology", async (profile) => {
    const workspace = path.join(root, `engine-${profile.replaceAll("_", "-")}`);
    command([
      "init", workspace, "--template", "paper.survey",
      "--topic", "A survey of memory architectures for planning agents",
      "--research-paper-profile", profile,
      "--", "--research-provider", "multi", "--research-workflow-profile", "fast",
      "--research-target-candidates", "120", "--research-query-budget", "1",
      "--research-writing-strategy", "llm_sections", "--target-length-words", "8000",
      "--taxonomy", "memory architecture",
    ]);

    // The brief is the supported authored input.  Switch its approval policy
    // and regenerate through the public proxy so this acceptance fixture
    // exercises a real pause/resume checkpoint instead of silently choosing
    // the scaffold's automatic approval default.
    const briefPath = path.join(workspace, "writing", "project-brief.yaml");
    // The general-paper run IS the qualified candidate: its brief, with only
    // this paper's topic, scope and length. Qualification records the same
    // workflow, so the shape asserted below is the one that executes.
    if (profile === "general_paper") candidate.applyCandidateBrief(workspace);
    const brief = await fs.readFile(briefPath, "utf-8");
    await fs.writeFile(briefPath, brief.replace("outline_approval: auto", "outline_approval: human"), "utf-8");
    command(["writing", "sync", workspace]);
    if (profile === "general_paper") {
      const compiled = parse(await fs.readFile(path.join(workspace, "writing", "malaclaw.yaml"), "utf-8"));
      expect(workflowShapeDigest(compiled)).toBe(candidate.candidateWorkflow().digest);
    }
    // Keep the deterministic landmark in the same live-shaped corpus.  This
    // exercises landmark coverage as a real release condition rather than
    // letting the scaffold name a source that the fake providers cannot have.
    await fs.writeFile(path.join(workspace, "writing", ".malaclaw", "fixtures", "research", "landmark-candidates.json"), JSON.stringify({
      version: 1,
      candidates: [{
        name: "Fixture Semantic 1",
        why_canonical: "This controlled fixture is the representative source used to verify landmark resolution and citation coverage.",
        expected_identifiers: { doi: "10.9999/semantic.1" },
        confidence: "high",
      }],
    }, null, 2), "utf-8");

    // The scaffold's generic dry-run content is deliberately not accepted as
    // a semantic judgment.  This is the required failed gate: the engine has
    // already performed isolated task commits for retrieval/classification,
    // and stops on a model artifact that its real validator rejects.
    const first = failedCommand(["run", workspace, "--simulate"]);
    expect(first).toContain("semantic_screen");
    const statePath = path.join(workspace, "writing", ".malaclaw", "flow", "state.json");
    const initial = JSON.parse(await fs.readFile(statePath, "utf-8")) as FlowState;
    expect(initial.status).toBe("failed");
    expect(initial.units?.recall?.status).toBe("succeeded");
    expect(initial.units?.semantic_screen?.lastError).toContain("semantic-screen contract");
    expect(initial.units?.semantic_screen?.lastError).not.toContain("undeclared_write");

    // The repair is generated from the canonical candidates the engine
    // committed, rather than inventing IDs in the fixture.  This is how the
    // eventual full fixture will construct every deterministic model response.
    const candidates = JSON.parse(await fs.readFile(
      path.join(workspace, "writing", "sources", "semantic-screening-candidates.json"), "utf-8",
    )) as { candidates: Array<{ id: string }> };
    const fixturePath = path.join(workspace, "writing", ".malaclaw", "fixtures", "sources", "semantic-screening.json");
    await fs.mkdir(path.dirname(fixturePath), { recursive: true });
    await fs.writeFile(fixturePath, JSON.stringify({
      version: 1,
      screenings: candidates.candidates.map((candidate) => ({
        source_id: candidate.id,
        taxonomy_cells: ["memory architecture"],
        chapter_role: "comparison",
        semantic_relevance: "high",
        rationale: "The retrieved study reports a bounded comparison of memory architecture choices for planning agents.",
        recommended_depth: "B",
        fulltext_priority: true,
      })),
    }, null, 2), "utf-8");

    // Public retry clears only the failed unit.  `--reset` is intentionally
    // not used: the acceptance requirement is that retrieval and accepted
    // state survive the repair rather than being recomputed from scratch.
    command(["writing", "--", "retry", workspace]);
    const second = failedCommand(["run", workspace, "--simulate"]);
    expect(second).toContain("source_evidence_extract");
    const repaired = JSON.parse(await fs.readFile(statePath, "utf-8")) as FlowState;
    expect(repaired.units?.semantic_screen?.status).toBe("succeeded");
    expect(repaired.units?.fulltext?.status).toBe("succeeded");
    expect(repaired.units?.source_evidence_extract?.lastError).toContain("source-evidence contract");

    // Construct the next fake-model answer from the committed, bounded
    // full-text workset.  The excerpts are copied byte-for-byte from the
    // retrieved body so certification—not a fixture assertion—decides whether
    // the packets are acceptable.
    const evidenceCandidates = JSON.parse(await fs.readFile(
      path.join(workspace, "writing", "sources", "source-evidence-candidates.json"), "utf-8",
    )) as { candidates: Array<{ id: string; fulltext_path: string }> };
    const packets = await Promise.all(evidenceCandidates.candidates.map(async (candidate) => {
      const text = await fs.readFile(path.join(workspace, "writing", candidate.fulltext_path), "utf-8");
      const excerpt = text.split("\n").find((line) => line.trim().split(/\s+/).length >= 12)?.trim();
      if (!excerpt) throw new Error(`fixture full text for ${candidate.id} has no claim-bearing sentence`);
      return {
        source_id: candidate.id,
        recommended_depth: "B",
        claims: [{
          claim: "The study reports a bounded comparison of memory architectures for planning agents.",
          supporting_excerpt: excerpt,
          locator: "fixture opening paragraph",
          comparison_dimensions: ["memory architecture", "planning integration"],
          limitations: ["The fixture represents a bounded offline evidence corpus."],
        }],
      };
    }));
    const packetsFixture = path.join(workspace, "writing", ".malaclaw", "fixtures", "evidence", "source-packets.json");
    await fs.mkdir(path.dirname(packetsFixture), { recursive: true });
    await fs.writeFile(packetsFixture, JSON.stringify({ version: 1, packets }, null, 2), "utf-8");

    command(["writing", "--", "retry", workspace]);
    const third = failedCommand(["run", workspace, "--simulate"]);
    expect(third).toContain("outline");
    const certified = JSON.parse(await fs.readFile(statePath, "utf-8")) as FlowState;
    expect(certified.units?.source_evidence_extract?.status).toBe("succeeded");
    expect(certified.units?.certify_source_evidence?.status).toBe("succeeded");
    expect(certified.units?.finalize_evidence_depth?.status).toBe("succeeded");

    // A survey outline is a durable cross-stage contract, not a pair of
    // generic sections.  Build it from committed classified IDs, including
    // all roles required by the survey and readiness audits.
    const classified = (await fs.readFile(path.join(workspace, "writing", "sources", "classified_sources.jsonl"), "utf-8"))
      .trim().split("\n").map((line) => JSON.parse(line) as { id: string });
    const sourceIds = classified.map((source) => source.id);
    const outlineSections = [
      ["introduction", "Introduction: Scope, Gap, and Contributions", "introduction_gap_contributions", ["memory", "planning"]],
      ["taxonomy", "Background and Multi-Axis Taxonomy", "multi_axis_taxonomy", ["taxonomy", "architecture"]],
      ["retrieval", "Retrieval Memory Method Family", "method_family", ["retrieval", "planning"]],
      ["persistent", "Persistent Memory Method Family", "method_family", ["persistence", "architecture"]],
      ["comparison", "Related Work Comparison and Evaluation", "related_work_differentiation", ["comparison", "evaluation"]],
      ["limitations", "Limitations, Future Work, and Conclusion", "limitations_future_work", ["limitations", "future work"]],
    ].map(([id, title, role, keywords], index) => ({
      id, title, role, keywords,
      target_words: 1300,
      purpose: `Establish the evidence-grounded role of ${title} in this bounded survey.`,
      source_ids: sourceIds.slice(index * 6, index * 6 + 6),
    }));
    const outlineFixture = path.join(workspace, "writing", ".malaclaw", "fixtures", "outline.json");
    await fs.writeFile(outlineFixture, `${JSON.stringify({ title: "Memory Architectures for Planning Agents", sections: outlineSections }, null, 2)}\n`, "utf-8");
    await fs.writeFile(path.join(workspace, "writing", ".malaclaw", "fixtures", "outline.md"), [
      "# Memory Architectures for Planning Agents", "",
      ...outlineSections.flatMap((section) => [`## ${section.title}`, "", section.purpose, ""]),
    ].join("\n"), "utf-8");
    await fs.writeFile(path.join(workspace, "writing", ".malaclaw", "fixtures", "reviews", "outline-review.json"), `${JSON.stringify({
      version: 1,
      summary: "The outline maps the bounded evidence corpus to distinct survey functions and leaves no unresolved structural blocker.",
      strengths: ["Each method-family chapter has a separate evidence allocation.", "The comparison and limitation sections make the survey argument explicit."],
      findings: [],
    }, null, 2)}\n`, "utf-8");

    // The failed survey-contract gate is repaired through the public outline
    // reopen command.  It deliberately keeps retrieval, full text, and
    // certified evidence completed while rematerializing the changed outline
    // and its downstream consumers.
    command([
      "writing", "--", "outline", "revise", workspace,
      "--message", "Replace the generic outline with the evidence-grounded survey structure in the supplied revision fixture.",
    ]);
    command(["run", workspace, "--simulate"]);
    const paused = JSON.parse(await fs.readFile(statePath, "utf-8")) as FlowState;
    expect(paused.status).toBe("paused_for_approval");
    // The script writes its approval brief before the engine enters the
    // human pause, so the unit itself is committed while the flow records a
    // pending approval token for it.
    expect(paused.units?.outline_approval_gate?.status).toBe("succeeded");
    expect(paused.pendingApprovals?.some((approval) => approval.stageId === "outline_approval_gate")).toBe(true);
    expect(paused.units?.outline?.status).toBe("succeeded");
    const acceptedEvidence = await fs.readFile(path.join(workspace, "writing", "evidence", "active-validated-source-evidence.json"), "utf-8");

    // The operator action is public too.  Resume must preserve both completed
    // retrieval work and the accepted evidence body; neither is re-created by
    // the resume path.
    command(["writing", "approve", workspace, "--batch"]);
    const afterApproval = JSON.parse(await fs.readFile(statePath, "utf-8")) as FlowState;
    expect(afterApproval.status).not.toBe("paused_for_approval");
    expect(await fs.readFile(path.join(workspace, "writing", "evidence", "active-validated-source-evidence.json"), "utf-8")).toBe(acceptedEvidence);
    expect(afterApproval.units?.recall?.status).toBe("succeeded");
    expect(afterApproval.units?.recall?.lastError).toBeUndefined();

    // The resumed graph first commits citation planning and evidence
    // allocation.  Its unconfigured artifact-plan model output is invalid by
    // design, giving the fixture a real public-command checkpoint from which
    // to read the allocator's durable section packets before any prose stage
    // can run.
    // Init includes a benign empty-plan dry-run fixture.  Remove it so this
    // test reaches the actual model-contract failure rather than silently
    // accepting a plan with no reader-facing artifact.
    await fs.rm(path.join(workspace, "writing", ".malaclaw", "fixtures", "reviews", "artifact-plan.json"), { force: true });
    const artifactPlanFailure = failedCommand(["run", workspace, "--simulate"]);
    expect(artifactPlanFailure).toContain("initial_artifact_plan");
    const allocationCheckpoint = JSON.parse(await fs.readFile(statePath, "utf-8")) as FlowState;
    expect(allocationCheckpoint.units?.allocate_evidence?.status).toBe("succeeded");
    expect(allocationCheckpoint.units?.initial_artifact_plan?.status).toBe("failed");

    // The real LLM drafting boundary receives deterministic but substantive
    // prose.  Each sentence has a distinct lexical spine so the production
    // redundancy gate remains live, and every section cites only its declared
    // evidence-backed sources.  Use the committed allocation rather than the
    // outline's proposed source_ids: allocation is allowed to rebalance the
    // corpus, and a writer that cites the proposal instead of its actual
    // packet must fail the same ledger validator as a real run.
    const allocatedSources = new Map<string, string[]>();
    const certifiedIds = new Set((JSON.parse(acceptedEvidence) as {
      entries: Array<{ packet: { source_id: string } }>;
    }).entries.map((entry) => entry.packet.source_id));
    for (const section of outlineSections) {
      const packet = JSON.parse(await fs.readFile(
        path.join(workspace, "writing", "evidence", `section-${section.id}.json`), "utf-8",
      )) as { source_ids: string[]; chunks: Array<{ id: string; source_id: string }> };
      // A packet may also name metadata-only candidates. A fake writer must
      // obey the same accepted-evidence boundary as a live writer, especially
      // when the general policy's smaller evidence cap excludes candidates.
      const citeable = packet.source_ids.filter((id) => certifiedIds.has(id)
        && packet.chunks.some((chunk) => chunk.source_id === id && chunk.id === `${id}:p1`));
      expect(citeable.length).toBeGreaterThan(0);
      allocatedSources.set(section.id as string, citeable);
    }
    const chapterFixtures = path.join(workspace, "writing", ".malaclaw", "fixtures", "chapters");
    await fs.mkdir(chapterFixtures, { recursive: true });
    const revisionFixtures = path.join(
      workspace, "writing", ".malaclaw", "fixtures", "units",
      "improve-r1-action_dispatch.revise_sections[required-final-release-revise-sections-1]", "chapters",
    );
    const reviewRevisionFixtures = path.join(
      workspace, "writing", ".malaclaw", "fixtures", "units",
      profile === "general_paper"
        ? "improve-r1-action_dispatch.revise_sections[required-final-release-revise-sections]"
        : "improve-r1-action_dispatch.revise_sections[required-final-release-revise-sections-2]", "chapters",
    );
    const followupReviewFixtures = path.join(
      workspace, "writing", ".malaclaw", "fixtures", "units",
      "improve-r2-action_dispatch.revise_sections[required-final-release-revise-sections]", "chapters",
    );
    await fs.mkdir(revisionFixtures, { recursive: true });
    await fs.mkdir(reviewRevisionFixtures, { recursive: true });
    await fs.mkdir(followupReviewFixtures, { recursive: true });
    // The allocation deliberately shares a few high-value sources across
    // sections. For a prose rewrite, keep each source marker in one chapter:
    // otherwise the source ID itself becomes a repeated five-word n-gram even
    // when the surrounding prose is newly written. This preserves all 41
    // cited sources while retaining more than the configured B-depth floor in
    // every section.
    const revisionSources = new Map<string, string[]>();
    const assignedRevisionSources = new Set<string>();
    for (const section of outlineSections) {
      const available = allocatedSources.get(section.id as string)!
        .filter((source) => profile === "general_paper" || !assignedRevisionSources.has(source));
      expect(available.length).toBeGreaterThan(0);
      available.forEach((source) => assignedRevisionSources.add(source));
      revisionSources.set(section.id as string, available);
    }
    expect(assignedRevisionSources.size).toBeGreaterThanOrEqual(profile === "general_paper" ? 1 : 30);
    // One sampled claim per section, present verbatim in every scripted version
    // of that chapter and citing a source each version cites. The scripted
    // judge quotes it exactly, which release now verifies.
    const anchorSource = (id: string) => {
      const allocated = allocatedSources.get(id)!;
      return (revisionSources.get(id) ?? []).find((source) => allocated.includes(source)) ?? allocated[0]!;
    };
    const anchorClaim = (id: string) => `Anchor ${id} grounds ${id} scoped comparison in certified ${id} evidence.`;
    const anchorLine = (id: string) => `${anchorClaim(id).slice(0, -1)} [source:${anchorSource(id)}:p1].`;
    for (const section of outlineSections) {
      const citations = allocatedSources.get(section.id as string)!;
      const sentences = Array.from({ length: 82 }, (_, index) => {
        const ordinal = `${section.id}-${index + 1}`;
        const source = citations[index % citations.length]!;
        return `In locus-${ordinal}, analytic-${ordinal} compares mechanism-${ordinal} with context-${ordinal}, traces implication-${ordinal} through constraint-${ordinal}, and qualifies interpretation-${ordinal} against alternative-${ordinal} [source:${source}:p1].`;
      });
      await fs.writeFile(path.join(chapterFixtures, `${section.id}.md`), [
        `# ${section.title}`, "", anchorLine(section.id as string), "", ...sentences, "",
      ].join("\n"), "utf-8");
      // The first draft deliberately has a cross-section phrase pattern that
      // the real redundancy gate catches. The dispatched revision's fixture
      // is scoped to the generated action instance and rewrites its declared
      // chapter glob. Each five-word span contains section-local vocabulary,
      // so the evaluator sees a genuine metric improvement rather than an
      // action that merely produces a revision report.
      const revised = Array.from({ length: 82 }, (_, index) => {
        const sources = revisionSources.get(section.id as string)!;
        // A source identifier itself contains several words. Repeating one in
        // every otherwise-unique sentence is still real n-gram redundancy, so
        // keep every certified marker at or below the gate's duplicate limit.
        const candidate = index < sources.length * 2 ? sources[Math.floor(index / 2)] : undefined;
        // The anchor line cites its source once; drop one of that source's two
        // in-text citations so it stays within the duplicate limit too.
        const source = candidate === anchorSource(section.id as string) && index % 2 === 0 ? undefined : candidate;
        const token = `${section.id}glyph${index + 1}`;
        const citation = source === undefined ? "" : ` [source:${source}:p1]`;
        return `${token} frames ${token} evidence; ${token} compares ${token} mechanisms; ${token} situates ${token} constraints; ${token} qualifies ${token} implications.${citation}`;
      });
      await fs.writeFile(path.join(revisionFixtures, `${section.id}.md`), [
        `# ${section.title}`, "", anchorLine(section.id as string), "", ...revised, "",
      ].join("\n"), "utf-8");
      // The review-score repair uses the same bounded prose revision. Its
      // fixture must not fall back to the shared initial draft and silently
      // undo the preceding redundancy repair between two valid actions.
      await fs.writeFile(path.join(reviewRevisionFixtures, `${section.id}.md`), [
        `# ${section.title}`, "", anchorLine(section.id as string), "", ...revised, "",
      ].join("\n"), "utf-8");
      await fs.writeFile(path.join(followupReviewFixtures, `${section.id}.md`), [
        `# ${section.title}`, "", anchorLine(section.id as string), "", ...revised, "",
      ].join("\n"), "utf-8");
    }
    const claimRows = outlineSections.flatMap((section, index) => {
      // The scripted judge replays one sample, so it must describe a claim the
      // manuscript makes in every version it judges: a source the draft and
      // every scripted revision both cite. Release validates exactly that.
      const source = anchorSource(section.id as string);
      return ["reviewer-a", "reviewer-b"].map((reviewer_id) => JSON.stringify({
        sample_id: `fixture-claim-${index + 1}`,
        reviewer_id,
        source_id: source,
        chapter: section.id,
        claim: anchorClaim(section.id as string),
        evidence_ref: `${source}:p1`,
        evidence_locators: ["fixture opening paragraph"],
        verdict: "entailed",
        rationale: "The deterministic fixture cites the local evidence packet directly.",
        subject_key: `${section.id}-comparison`,
        polarity: "qualifies",
      }));
    });
    await fs.writeFile(path.join(workspace, "writing", ".malaclaw", "fixtures", "reviews", "claim-judgments.jsonl"), `${claimRows.join("\n")}\n`, "utf-8");
    await fs.writeFile(path.join(workspace, "writing", ".malaclaw", "fixtures", "reviews", "artifact-plan.json"), `${JSON.stringify({
      version: 1,
      intents: [{
        id: "publication-year-distribution",
        kind: "metadata_plot",
        rationale: "The publication-year distribution makes the recency of the evidence base visible to readers before comparative synthesis.",
        section_id: "introduction",
        plot_metric: "publication_year",
        acceptance_criteria: [{ metric: "verified_metadata_plots", target: 1 }],
      }],
    }, null, 2)}\n`, "utf-8");
    await fs.writeFile(path.join(workspace, "writing", ".malaclaw", "fixtures", "figures", "placement-plan.json"), `${JSON.stringify({
      version: 1,
      placements: [],
      metadata_plots: [{
        metric: "publication_year",
        title: "Publication years in the reviewed corpus",
        caption: "Distribution of publication years for the evidence-backed sources used in this survey.",
        insight: "The bounded corpus is recent enough to frame present planning-agent memory design without treating recency as a proxy for quality.",
      }],
    }, null, 2)}\n`, "utf-8");

    // The initial generic scorecard is intentionally an 8/10 raw review and
    // therefore receives the scorer's first-round cap of 7.  A completed
    // revision must be reviewed again; provide that *unit-scoped* model
    // response rather than replacing the initial scorecard.  The deterministic
    // scorer still applies its per-round gain cap (7 -> 8.5), so this proves a
    // measured post-repair improvement instead of fixture-asserting release
    // success.  No weaknesses remain because the dispatched prose repair and
    // its evidence/citation checks are independently exercised below.
    const repairedScorecard = JSON.parse(await fs.readFile(
      path.join(workspace, "writing", ".malaclaw", "fixtures", "reviews", "scorecard.json"), "utf-8",
    )) as { personas: Array<{ scores: Record<string, number>; weaknesses: unknown[]; summary?: string }> };
    for (const persona of repairedScorecard.personas) {
      Object.keys(persona.scores).forEach((dimension) => { persona.scores[dimension] = 9; });
      persona.weaknesses = [];
      persona.summary = "The repaired manuscript now meets the bounded survey's evidence, synthesis, and reader-facing clarity criteria.";
    }
    const repairedReviewFixture = path.join(
      workspace, "writing", ".malaclaw", "fixtures", "units", "improve-r1-review", "reviews", "scorecard.json",
    );
    await fs.mkdir(path.dirname(repairedReviewFixture), { recursive: true });
    await fs.writeFile(repairedReviewFixture, `${JSON.stringify(repairedScorecard, null, 2)}\n`, "utf-8");

    // Public retry resets only the rejected model checkpoint.  The committed
    // allocation and every earlier accepted research artifact remain intact.
    command(["writing", "--", "retry", workspace]);

    // Restart from the approval checkpoint.  The renderer is a real script
    // stage, so visual QA cannot be precomputed: its response is bound to the
    // manifest it commits.  First prove the invalid generic model artifact is
    // rejected, then derive a deterministic fixture from that committed
    // manifest and retry only the failed visual-review unit.
    const visualFailure = failedCommand(["run", workspace, "--simulate"]);
    expect(visualFailure).toContain("visual_review");
    const renderedManifest = JSON.parse(await fs.readFile(
      path.join(workspace, "writing", "reports", "visual-render-manifest.json"), "utf-8",
    ));
    const renderedPages = (renderedManifest.rendered_pages as Array<{ page: number }>).map((page) => page.page);
    // The run can rebuild the PDF in later quality rounds.  The dry-run
    // fixture expands this task-local digest at each invocation, preserving
    // the same binding a real multimodal reviewer must provide.
    const renderManifestDigest = "{{sha256:reports/visual-render-manifest.json}}";
    await fs.writeFile(path.join(workspace, "writing", ".malaclaw", "fixtures", "reviews", "visual-qa.json"), `${JSON.stringify({
      version: 1,
      render_manifest_sha256: renderManifestDigest,
      status: "pass",
      inspected_pages: renderedPages,
      observations: renderedPages.map((page) => ({ page, observation: "The caption-bearing fixture plot is legible, placed with its supporting discussion, and has no clipped labels." })),
      findings: [],
      summary: "Every rendered caption page is legible and supports the paper's evidence discussion.",
    }, null, 2)}\n`, "utf-8");
    await fs.writeFile(path.join(workspace, "writing", ".malaclaw", "fixtures", "reviews", "visual-qa.md"), "# Visual QA\n\nThe rendered evidence plot is legible and correctly captioned.\n", "utf-8");
    command(["writing", "--", "retry", workspace]);
    command(["run", workspace, "--simulate"]);
    const afterResume = JSON.parse(await fs.readFile(statePath, "utf-8")) as FlowState;
    expect(afterResume.status).toBe("completed");
    expect(Object.values(afterResume.units ?? {}).filter((unit) => unit.status === "failed")).toEqual([]);
    expect(afterResume.units?.final_validate?.status).toBe("succeeded");
    expect(afterResume.units?.package_submission?.status).toBe("succeeded");
    expect(afterResume.units?.citation_plan?.status).toBe("succeeded");
    expect(afterResume.units?.recall?.status).toBe("succeeded");
    expect(await fs.readFile(path.join(workspace, "writing", "evidence", "active-validated-source-evidence.json"), "utf-8")).toBe(acceptedEvidence);

    // Packaging is not accepted merely because a directory exists. Copy the
    // released source tree to an empty directory and build from that copy so
    // hidden workspace dependencies cannot make a broken submission look
    // releasable. `latexmk` performs the required bibliography passes too.
    const packageRoot = path.join(workspace, "writing", "build", "submission", "arxiv");
    const cleanCompileRoot = path.join(workspace, "clean-package-compile");
    await fs.cp(packageRoot, cleanCompileRoot, { recursive: true });
    execFileSync("latexmk", ["-pdf", "-interaction=nonstopmode", "-halt-on-error", "main.tex"], {
      cwd: cleanCompileRoot,
      stdio: "pipe",
      timeout: 120_000,
    });
    await expect(fs.stat(path.join(cleanCompileRoot, "main.pdf"))).resolves.toBeTruthy();
  }, 720_000);
});
