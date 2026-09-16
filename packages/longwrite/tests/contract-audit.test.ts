import { describe, expect, it } from "vitest";
import { compileModeToManifest, type CompileResearchPolicy } from "../src/lib/compiler.js";
import { loadMode } from "../src/lib/modes.js";
import { auditWorkflowContracts, formatContractFindings } from "../src/lib/validation/contract-audit.js";

/**
 * The dependency audit, run over every supported paper configuration.
 *
 * A missing dependency should cost a CI run, not a flagship run. Each case
 * below is a configuration a user can actually select, and the paths that
 * differ between them — outline review on/off, seed rehearsal vs. live
 * provider, repository evidence, empirical handoff — are exactly the places
 * the three hand-copied evidence chains had already drifted apart.
 */

function policy(overrides: Partial<CompileResearchPolicy> = {}): CompileResearchPolicy {
  return {
    targetCandidates: 240,
    queryBudget: 30,
    taxonomy: ["memory", "planning", "evaluation"],
    fulltextMaxSources: 40,
    allowPdfDownload: false,
    verificationMaxSources: 40,
    writingStrategy: "scaffold_then_revise",
    ...overrides,
  };
}

type Scenario = {
  name: string;
  mode: string;
  provider: "seed" | "multi";
  policy: CompileResearchPolicy;
};

const scenarios: Scenario[] = [
  {
    name: "agentic survey, live provider, outline review on",
    mode: "auto_research_agentic", provider: "multi",
    policy: policy({ semanticScreenEnabled: true, outlineReviewEnabled: true, outlineReviewMaxRounds: 2, outlineApprovalMode: "auto", improvementMaxRounds: 2, workflowProfile: "deep" }),
  },
  {
    name: "agentic survey, live provider, outline review off",
    mode: "auto_research_agentic", provider: "multi",
    policy: policy({ semanticScreenEnabled: true, outlineReviewEnabled: false, improvementMaxRounds: 2, workflowProfile: "deep" }),
  },
  {
    name: "agentic survey, seed rehearsal",
    mode: "auto_research_agentic", provider: "seed",
    policy: policy({ semanticScreenEnabled: true, outlineReviewEnabled: true, outlineReviewMaxRounds: 2, outlineApprovalMode: "auto" }),
  },
  {
    name: "agentic survey, semantic screening disabled",
    mode: "auto_research_agentic", provider: "multi",
    policy: policy({ semanticScreenEnabled: false, outlineReviewEnabled: false }),
  },
  {
    name: "agentic survey, human outline approval",
    mode: "auto_research_agentic", provider: "multi",
    policy: policy({ semanticScreenEnabled: true, outlineReviewEnabled: true, outlineReviewMaxRounds: 2, outlineApprovalMode: "human", workflowProfile: "deep" }),
  },
  {
    name: "repository-evidence survey",
    mode: "auto_research_agentic", provider: "multi",
    policy: policy({
      semanticScreenEnabled: true, outlineReviewEnabled: true, outlineReviewMaxRounds: 2,
      outlineApprovalMode: "auto", paperProfile: "flagship_long_github_paper",
      codebases: [{ id: "demo", repo_url: "https://example.test/demo", ref: "main" } as never],
    }),
  },
];

async function compile(scenario: Scenario): Promise<{ workflow: { stages: unknown[] } }> {
  const mode = await loadMode(scenario.mode);
  return compileModeToManifest(mode, {
    projectId: "contract-audit",
    artifactType: "research_paper",
    topic: "memory architecture",
    researchProvider: scenario.provider,
    researchPolicy: scenario.policy,
  } as never) as never;
}

describe("compiled workflow contract audit", () => {
  for (const scenario of scenarios) {
    it(`declares every dependency it needs: ${scenario.name}`, async () => {
      const manifest = await compile(scenario);

      const findings = auditWorkflowContracts(manifest.workflow);

      expect(findings, `\n${formatContractFindings(findings)}\n`).toEqual([]);
    });
  }

  it("catches a required input that nothing produces", async () => {
    const findings = auditWorkflowContracts({
      stages: [
        { id: "producer", outputs: ["a.json"] },
        { id: "consumer", inputs: ["a.json", "never-written.json"] },
      ],
    });

    expect(findings).toEqual([
      expect.objectContaining({ code: "missing_producer", stage: "consumer", artifact: "never-written.json" }),
    ]);
  });

  it("catches an unconditional consumer of a conditionally produced artifact", async () => {
    // This is the citation-plan defect in miniature: the plan producer was
    // inserted only when outline review was enabled, while its consumer ran
    // on every path.
    const findings = auditWorkflowContracts({
      stages: [
        { id: "maybe_plan", when: "outline_review_enabled >= 1", outputs: ["sources/citation_plan.jsonl"] },
        { id: "always_consumes", inputs: ["sources/citation_plan.jsonl"] },
      ],
    });

    expect(findings).toEqual([
      expect.objectContaining({ code: "conditional_producer", stage: "always_consumes" }),
    ]);
  });

  it("accepts a conditional consumer of a conditionally produced artifact", async () => {
    const findings = auditWorkflowContracts({
      stages: [
        { id: "maybe_plan", when: "x >= 1", outputs: ["sources/citation_plan.jsonl"] },
        { id: "maybe_consumes", when: "x >= 1", inputs: ["sources/citation_plan.jsonl"] },
      ],
    });

    expect(findings).toEqual([]);
  });

  it("catches an input whose only producer runs later", async () => {
    const findings = auditWorkflowContracts({
      stages: [
        { id: "consumer", inputs: ["late.json"] },
        { id: "producer", outputs: ["late.json"] },
      ],
    });

    expect(findings).toEqual([
      expect.objectContaining({ code: "unreachable_input", stage: "consumer" }),
    ]);
  });

  it("allows a loop member to read what a sibling produced on a previous round", async () => {
    const findings = auditWorkflowContracts({
      stages: [
        { id: "seed", outputs: ["state.json"] },
        {
          id: "loop", type: "loop", max_rounds: 2, stages: [
            { id: "reads_then_writes", inputs: ["report.json"], outputs: ["state.json"] },
            { id: "writes_report", inputs: ["state.json"], outputs: ["report.json"] },
          ],
        },
      ],
    });

    expect(findings).toEqual([]);
  });

  it("catches a prompt that names an artifact the stage never declared", async () => {
    const findings = auditWorkflowContracts({
      stages: [
        { id: "producer", outputs: ["evidence/comparison-dimensions.json"] },
        {
          id: "extract",
          inputs: ["sources/source-evidence-candidates.json"],
          outputs: ["evidence/source-packets.json"],
          instructions: ["Reuse a label from evidence/comparison-dimensions.json whenever one fits."],
        },
        { id: "candidates", outputs: ["sources/source-evidence-candidates.json"] },
      ],
    });

    expect(findings.map((finding) => finding.code)).toContain("undeclared_read");
  });

  it("treats a glob producer as satisfying a narrower declared dependency", async () => {
    const findings = auditWorkflowContracts({
      stages: [
        { id: "ingest", outputs: ["fulltext/**"] },
        { id: "read", inputs: ["fulltext/paper-a.md"] },
      ],
    });

    expect(findings).toEqual([]);
  });
});
