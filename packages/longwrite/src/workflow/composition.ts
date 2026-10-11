import { withClaimJudgeAcceptance } from "./claim-judge.js";
import { stringify as stringifyYaml } from "yaml";
import { CAPABILITY_TEMPLATES, toolCeilingFor } from "../lib/registry/capabilities.js";
import { capabilitiesOfPhase, phaseOf, type PhaseId } from "../lib/registry/phases.js";
import { verifierIds } from "../lib/registry/verifiers.js";
import { renderPlannerInstructions } from "../lib/registry/render.js";
import { metricDefinition, metricsOfTier } from "../lib/registry/metrics.js";
import { metricId } from "../lib/registry/ids.js";
import { mergedStateReads, stageOperationContract } from "./operation-contracts.js";
import { withFulltextCheckpoints } from "./fulltext-checkpoints.js";
import { action, agentStage, foreachStage, loopStage, scriptStage } from "malaclaw/sdk";
import path from "node:path";
import type { LongWriteModeDef } from "../lib/mode-schema.js";
import { packageRoot } from "../lib/paths.js";
import type { ResearchProviderId } from "../lib/research/providers.js";
import type { RuntimeProfileDef } from "../lib/runtime-profiles.js";
import { researchWorkflowProfileDef, type ResearchWorkflowProfile } from "../lib/research/workflow-profiles.js";
import { paperProfile, type PaperProfileId } from "../lib/paper-profiles.js";
import { evidenceDomain, type EvidenceDomainId } from "../lib/research/evidence-domains.js";
import type { CodebaseConfig } from "../lib/research/codebase-contract.js";
import { declaredOutputPaths, declaredOutputSchemaRefs } from "./base.js";
import { withLongformStages as buildLongformWorkflow } from "./drafting.js";
import { withResearchScriptStages as buildResearchCoreWorkflow } from "./research-core.js";
import { withProductionAutoResearchV2 } from "./production-v2.js";
import {
  certifySourceEvidenceStage,
  evidenceSufficiencyStage,
  finalizeEvidenceDepthStage,
  sourceEvidenceExtractStage,
} from "./evidence-chain.js";

export type CompileRunLimits = {
  max_recorded_tokens?: number;
  max_unit_minutes?: number;
  max_active_run_minutes?: number;
  on_limit?: "pause";
};

export type CompileStageOverride = {
  runtime?: string;
  model?: string;
  model_reasoning_effort?: string;
  model_tier?: string;
  enabled?: boolean;
  requires_human_approval?: boolean;
  max_parallel?: number;
};

export type CompileExecutionDefaults = {
  model?: string;
  model_reasoning_effort?: string;
};

export type CompileResearchPolicy = {
  /** Survey workspaces obtain their brief from project-brief.yaml.  The
   * generated Markdown document is an input, not a model-owned draft. */
  briefDriven?: boolean;
  workflowProfile?: ResearchWorkflowProfile;
  targetCandidates: number;
  queryBudget: number;
  taxonomy: string[];
  maxLandmarkCandidates?: number;
  paperProfile?: PaperProfileId;
  /** Versioned evidence domain extension; see lib/research/evidence-domains.ts. */
  evidenceDomain?: EvidenceDomainId;
  codebases?: CodebaseConfig[];
  codebaseDiscovery?: { enabled: boolean; queryBudget: number; maxCandidates: number; maxReadmeFetches: number; maxSelected: number; requireLicense: boolean; includeArchived: boolean; languages: string[] };
  fulltextMaxSources: number;
  allowPdfDownload: boolean;
  semanticScreenEnabled?: boolean;
  outlineReviewEnabled?: boolean;
  outlineReviewMaxRounds?: number;
  outlineApprovalMode?: "auto" | "human";
  improvementMaxRounds?: number;
  verificationMaxSources: number;
  writingStrategy: "scaffold_then_revise" | "llm_sections";
  experiment?: { enabled: boolean; manifestPath?: string; codebaseId?: string; inputId?: string };
};

export type CompileOptions = {
  projectId: string;
  projectName?: string;
  topic?: string;
  researchProvider?: ResearchProviderId;
  runtimeProfile?: RuntimeProfileDef;
  runLimits?: CompileRunLimits;
  executionDefaults?: CompileExecutionDefaults;
  stageOverrides?: Record<string, CompileStageOverride>;
  researchPolicy?: CompileResearchPolicy;
};

function longwriteCommand(args: string[]): { cmd: string; args: string[] } {
  return {
    cmd: process.execPath,
    args: [path.join(packageRoot(), "dist", "cli.js"), ...args],
  };
}

function draftSectionCommand(): { cmd: string; args: string[] } {
  return longwriteCommand(["draft", "section", "."]);
}

function draftNovelCommand(): { cmd: string; args: string[] } {
  return longwriteCommand(["draft", "novel", "."]);
}

function draftTechnicalBookCommand(): { cmd: string; args: string[] } {
  return longwriteCommand(["draft", "technical-book", "."]);
}

function validateResearchCommand(): { cmd: string; args: string[] } {
  return longwriteCommand(["validate", "research", "."]);
}

function validateResearchAdvisoryCommand(): { cmd: string; args: string[] } {
  return longwriteCommand(["validate", "research", ".", "--advisory"]);
}

function isResearchMode(mode: LongWriteModeDef): boolean {
  return mode.artifact_type === "research_paper";
}


function validateNovelCommand(): { cmd: string; args: string[] } {
  return longwriteCommand(["validate", "novel", "."]);
}

function validateTechnicalBookCommand(): { cmd: string; args: string[] } {
  return longwriteCommand(["validate", "technical-book", "."]);
}

function validateLatexCommand(): { cmd: string; args: string[] } {
  return longwriteCommand(["validate", "latex", "."]);
}

function validateFiguresCommand(): { cmd: string; args: string[] } {
  return longwriteCommand(["validate", "figures", "."]);
}

function validateVisualReviewCommand(): { cmd: string; args: string[] } {
  return longwriteCommand(["validate", "visual-review", "."]);
}

function validateScorecardCommand(): { cmd: string; args: string[] } {
  return longwriteCommand(["validate", "scorecard", "."]);
}

function reviewScoreCommand(): { cmd: string; args: string[] } {
  return longwriteCommand(["review", "score", "."]);
}

function reviewRouteCommand(): { cmd: string; args: string[] } {
  return longwriteCommand(["review", "route", "."]);
}

function buildResearchCommand(): { cmd: string; args: string[] } {
  return longwriteCommand(["build", "research", "."]);
}

function buildVisualReviewCommand(): { cmd: string; args: string[] } {
  return longwriteCommand(["build", "visual-review", "."]);
}

function assessResearchCommand(): { cmd: string; args: string[] } {
  return longwriteCommand(["research", "assess", "."]);
}

function validateEvidenceLedgerCommand(): { cmd: string; args: string[] } {
  return longwriteCommand(["evidence", "validate-ledger", "."]);
}

function packagePublicationCommand(): { cmd: string; args: string[] } {
  return longwriteCommand(["publication", "package", "."]);
}

/** Attach the deterministic scoring pipeline to a completed-manuscript review:
 *  worker must produce reviews/scorecard.json (validated fail-closed), and
 *  `longwrite review score` computes the official review_score into
 *  reports/metrics.json — overwriting anything the worker self-reported, so
 *  stop_when compares against the toolchain's number, not the model's. */
function withScorecardContract(stage: Record<string, unknown>): Record<string, unknown> {
  const outputs = (stage.outputs as unknown[] | undefined) ?? [];
  return {
    ...stage,
    outputs: declaredOutputPaths(stage).includes("reviews/scorecard.json") ? outputs : [...outputs, "reviews/scorecard.json"],
    instructions: [
      ...((stage.instructions as string[] | undefined) ?? []),
      "Publication relevance is a required review dimension. Raise a major finding for any figure/table that is pipeline telemetry, source-inventory metadata, or a decorative chart rather than evidence needed to understand or test a specific paper claim. In particular, reject run counts, citation-depth/quality/provider distributions, venue/DOI inventories, packet-status columns, full source-title inventories, and generic one-color charts unless the manuscript makes a concrete analytical case for that exact artifact. Reject generic lead-ins such as 'The following figure/table supports this section'; require surrounding prose to state the comparison, inference, or limitation. Internal execution provenance belongs in workspace reports, not in the manuscript front matter.",
    ],
    validator_commands: [
      ...((stage.validator_commands as Array<Record<string, unknown>> | undefined) ?? []),
      validateScorecardCommand(),
      reviewScoreCommand(),
    ],
  };
}

function withResearchScriptStages(
  mode: LongWriteModeDef,
  topic?: string,
  provider: ResearchProviderId = "seed",
  policy?: CompileResearchPolicy,
): Record<string, unknown> {
  const workflow = structuredClone(mode.workflow) as { stages: Array<Record<string, unknown>> };
  if (!topic || !isResearchMode(mode)) return workflow;

  const mapStage = (stage: Record<string, unknown>, insideLoop = false): Record<string, unknown> => {
    if (String(stage.type) === "loop" && Array.isArray(stage.stages)) {
      return {
        ...stage,
        stages: stage.stages.map((child) => mapStage(child as Record<string, unknown>, true)),
      };
    }
    // Each research stage owns exactly its own artifacts (idempotent):
    // recall queries providers; score reads deduped; classify reads scored.
    if (String(stage.id) === "search_planner") {
      return {
        ...stage,
        validator_commands: [
          ...((stage.validator_commands as Array<Record<string, unknown>> | undefined) ?? []),
          longwriteCommand(["validate", "search-plan", "."]),
        ],
      };
    }
    if (String(stage.id) === "recall") {
      return {
        ...stage,
        runtime: "script",
        command: longwriteCommand([
          "research", "recall", ".", "--topic", topic, "--provider", provider,
          "--target-candidates", String(policy?.targetCandidates ?? 240),
          "--query-budget", String(policy?.queryBudget ?? 30),
        ]),
      };
    }
    if (String(stage.id) === "snowball_recall") {
      return { ...stage, runtime: "script", command: longwriteCommand(["research", "snowball", "."]) };
    }
    if (String(stage.id) === "venue_upgrade") {
      return { ...stage, runtime: "script", command: longwriteCommand(["research", "venue-upgrade", "."]) };
    }
    if (String(stage.id) === "structure_audit") {
      return { ...stage, runtime: "script", command: longwriteCommand(["review", "structure", "."]) };
    }
    if (String(stage.id) === "survey_contract") {
      return { ...stage, runtime: "script", command: longwriteCommand(["research", "survey-contract", "."]) };
    }
    if (String(stage.id) === "fulltext") {
      return {
        ...stage,
        runtime: "script",
        command: longwriteCommand([
          "research", "fulltext", ".",
          "--max-sources", String(policy?.fulltextMaxSources ?? 40),
          ...(policy?.allowPdfDownload === false ? ["--no-pdf-download"] : []),
        ]),
      };
    }
    if (String(stage.id) === "evidence_index") {
      return { ...stage, runtime: "script", command: longwriteCommand(["evidence", "index", "."]) };
    }
    if (String(stage.id) === "allocate_evidence") {
      return { ...stage, runtime: "script", command: longwriteCommand(["evidence", "allocate", "."]) };
    }
    if (String(stage.id) === "score") {
      return { ...stage, runtime: "script", command: longwriteCommand(["research", "score", "."]) };
    }
    if (String(stage.id) === "enrich") {
      return {
        ...stage,
        runtime: "script",
        command: longwriteCommand(["research", "enrich", ".", "--max-sources", "20", ...(provider === "seed" ? ["--disabled"] : [])]),
      };
    }
    if (String(stage.id) === "classify") {
      return {
        ...stage,
        runtime: "script",
        command: longwriteCommand(["research", "classify", ".", "--topic", topic]),
      };
    }
    if (String(stage.id) === "identity_reconcile") {
      return { ...stage, runtime: "script", command: longwriteCommand(["research", "reconcile-identities", "."]) };
    }
    if (String(stage.id) === "corpus_gates") {
      return { ...stage, runtime: "script", command: longwriteCommand(["research", "corpus-gates", "."]) };
    }
    if (String(stage.id) === "draft_sections" && Array.isArray(stage.steps)) {
      return {
        ...stage,
        steps: stage.steps.map((step) => String((step as { id?: unknown }).id) === "draft" && policy?.writingStrategy !== "llm_sections"
          ? { ...(step as Record<string, unknown>), runtime: "script", command: draftSectionCommand() }
          : step),
      };
    }
    if (["citation_ledger", "consolidate_citations"].includes(String(stage.id))) {
      return { ...stage, runtime: "script", command: longwriteCommand(["evidence", "consolidate", "."]) };
    }
    if (String(stage.id) === "evidence_audit") {
      return { ...stage, runtime: "script", command: longwriteCommand(["evidence", "audit", "."]) };
    }
    if (String(stage.id) === "verify_citations") {
      return {
        ...stage,
        runtime: "script",
        command: longwriteCommand(["research", "verify", ".", "--max-sources", String(policy?.verificationMaxSources ?? 30)]),
      };
    }
    if (["baseline_review", "review"].includes(String(stage.id))) {
      return withScorecardContract(stage);
    }
    if (String(stage.id) === "route") {
      return {
        ...stage,
        runtime: "script",
        command: reviewRouteCommand(),
      };
    }
    if (String(stage.id) === "claim_score") {
      return {
        ...stage,
        runtime: "script",
        command: longwriteCommand(["review", "claims", "."]),
      };
    }
    if (String(stage.id) === "claim_judge") return withClaimJudgeAcceptance(stage);
    if (String(stage.id) === "expand_research") {
      return {
        ...stage,
        runtime: "script",
        command: longwriteCommand(["research", "expand", "."]),
      };
    }
    if (["build", "initial_build", "rebuild"].includes(String(stage.id))) {
      return {
        ...stage,
        runtime: "script",
        command: buildResearchCommand(),
        validator_commands: [
          ...((stage.validator_commands as Array<Record<string, unknown>> | undefined) ?? []),
          // A loop rebuild is an intermediate artifact. Its citation ledger is
          // current, but URL verification intentionally occurs after the loop.
          // Full research validation therefore belongs to final_validate.
          ...(insideLoop || String(stage.id) === "initial_build" ? [] : [validateResearchCommand()]),
          validateFiguresCommand(),
          validateLatexCommand(),
        ],
      };
    }
    if (String(stage.id) === "render_visual_review") {
      return { ...stage, runtime: "script", command: buildVisualReviewCommand() };
    }
    if (String(stage.id) === "visual_review") {
      return {
        ...stage,
        // A captionless intermediate PDF is itself a repairable release
        // defect. Do not attach stale PNGs to a costly multimodal reviewer
        // and then retry it for a contract it can never satisfy. The renderer
        // records `visual_reviewable_pages = 0`; final validation still blocks
        // release and routes the defect to revise_visual_plan.
        when: "visual_reviewable_pages >= 1",
        validator_commands: [
          ...((stage.validator_commands as Array<Record<string, unknown>> | undefined) ?? []),
          validateVisualReviewCommand(),
        ],
      };
    }
    if (String(stage.id) === "assess") {
      return {
        ...stage,
        runtime: "script",
        command: assessResearchCommand(),
      };
    }
    if (String(stage.id) === "final_validate") {
      return {
        ...stage,
        runtime: "script",
        command: validateResearchCommand(),
      };
    }
    if (String(stage.id) === "package_submission") {
      return {
        ...stage,
        runtime: "script",
        command: packagePublicationCommand(),
      };
    }
    return stage;
  };
  workflow.stages = workflow.stages.map((stage) => mapStage(stage));
  return workflow;
}

/** Convert only the remediation segment of the base research skeleton into an
 * adaptive dispatcher. Retrieval, provenance, scoring, claim checks, build,
 * and release validation remain explicit deterministic contracts. */
function withAgenticResearchStages(workflow: Record<string, unknown>, policy?: CompileResearchPolicy, provider: ResearchProviderId = "seed"): Record<string, unknown> {
  const next = structuredClone(workflow) as { stages: Array<Record<string, unknown>> } & Record<string, unknown>;
  const selectedPaperProfile = paperProfile(policy?.paperProfile);
  // Discipline-specific extraction requirements come from the project's
  // declared evidence domain, never from the shared survey workflow. A paper
  // on an unrelated subject must not be asked for another field's metadata.
  const evidenceDomainInstructions = evidenceDomain(policy?.evidenceDomain).instructions;
  const architectureSourceRequirement = selectedPaperProfile.architectureDiagram.requiresPinnedCodebaseSource
    ? "An architecture_diagram requires a target section and at least one pinned `codebase:<id>` source from codebases/manifest.json."
    : `An architecture_diagram requires a target section and at least ${selectedPaperProfile.architectureDiagram.minSources} classified scholarly source IDs.`;
  const codebaseDiscoveryEnabled = policy?.codebaseDiscovery?.enabled === true;
  const hasCodebases = (policy?.codebases?.length ?? 0) > 0 || codebaseDiscoveryEnabled;
  // A newly scaffolded empirical workspace deliberately has no manifest yet.
  // It remains scaffoldable; sync after importing the audited bundle enables
  // the evidence stage and its downstream packet injection.
  const hasExperiment = policy?.experiment?.enabled === true && Boolean(policy.experiment.manifestPath);
  if (hasCodebases) {
    const searchPlanIndex = next.stages.findIndex((stage) => stage.id === "search_planner");
    if (searchPlanIndex < 0) throw new Error("auto_research_agentic requires search_planner before codebase preparation");
    const codebaseStages: Array<Record<string, unknown>> = [];
    if (codebaseDiscoveryEnabled) {
      codebaseStages.push(
        scriptStage({
          id: "github_codebase_recall",
          title: "Recall bounded GitHub codebase candidates",
          owner: "source-curator",
          inputs: ["sources/search-plan.json"],
          outputs: ["codebases/github-candidates.json"],
          validators: ["required_output_exists"], runtime: "script",
          command: longwriteCommand(["research", "github-codebase-recall", "."]),
        }),
        agentStage({
          id: "github_codebase_screen",
          title: "Screen GitHub candidates as software artifacts",
          owner: "analyst",
          inputs: ["codebases/github-candidates.json"],
          skills: ["codebases/github-candidates.json"],
          instructions: [
            "Read only codebases/github-candidates.json. Write ONLY codebases/github-selection.json as {version:1,selections:[{candidate_id,role,rationale}]}, where role is primary_artifact or supplementary_artifact.",
            "Select only repositories that materially support the paper's stated scope and taxonomy. Assess metadata, topics, and bounded README excerpts for relevance; do not infer implementation behavior, evaluation results, maintenance quality, or scientific validity from stars, forks, or a repository description.",
            selectedPaperProfile.requiresCodebase && (policy?.codebases?.length ?? 0) === 0
              ? "Select at least one and at most the configured maximum. This repository-study profile has no explicit codebase, so an empty selection is invalid. If no candidate is suitable, do not invent one: the run will stop with a repair report requiring a pinned research.codebases entry or a changed paper profile. A selected repository will later be pinned with Git and cited as software; it never substitutes for scholarly evidence."
              : "Select at most the configured maximum. Select no repository when none is relevant. A selected repository will later be pinned with Git and cited as software; it never substitutes for scholarly evidence.",
          ],
          outputs: ["codebases/github-selection.json", "reports/github-codebase-selection-repair.md"], validators: ["required_output_exists"],
          validator_commands: [longwriteCommand(["research", "repair-github-codebase-selection", "."])], retry: { max_attempts: 2 },
        }),
      );
    }
    codebaseStages.push(
      scriptStage({
        id: "codebase_prepare",
        title: "Snapshot configured codebase evidence",
        owner: "source-curator",
        inputs: ["project_brief.md", "sources/search-plan.json", ...(codebaseDiscoveryEnabled ? ["codebases/github-selection.json"] : [])],
        outputs: ["codebases/manifest.json", "codebases/mentioned-repositories.json", "evidence/codebase-chunks.jsonl", "evidence/codebase-context.md", "sources/codebases.bib"],
        validators: ["required_output_exists"],
        runtime: "script",
        command: longwriteCommand(["research", "codebases", "."]),
      }),
      agentStage({
        id: "codebase_architecture_analysis",
        title: "Analyze the pinned repository architecture",
        owner: "analyst",
        inputs: ["project_brief.md", "codebases/manifest.json", "evidence/codebase-context.md"],
        optional_inputs: ["evidence/codebase-chunks.jsonl"],
        skills: ["project_brief.md", "codebases/manifest.json", "evidence/codebase-context.md"],
        instructions: [
          "Read the pinned repository context as software evidence and write ONLY evidence/codebase-analysis.raw.json. Cover every codebase in codebases/manifest.json; do not execute code, infer benchmark results, or treat repository claims as independently validated scientific evidence.",
          "Schema: {version:1,codebases:[{codebase_id,summary,summary_locators,components:[{id,name,summary,locators}],entrypoints:[{id,name,summary,locators}],interfaces:[{from,to,relationship,summary,locators}],data_control_flows:[{summary,locators}],configuration_extension_points:[{id,name,summary,locators}],trust_boundaries:[{summary,locators}],operational_limitations:[{summary,locators}]}]}. All arrays are required; use [] when the bounded snapshot does not support that category. Include at least one component per codebase.",
          "Every summary, component, entrypoint, interface, flow, extension point, trust boundary, and limitation must cite one or more exact markers copied verbatim from evidence/codebase-context.md, for example `[codebase:repo:path/file.ts#L1-L40]`. A limitation must be an observed constraint in the supplied code/config/docs, not an argument from missing evidence. Preserve uncertainty and do not invent files, line ranges, components, relationships, or behavior.",
        ],
        outputs: ["evidence/codebase-analysis.raw.json", "evidence/codebase-analysis.json", "reports/codebase-analysis-repair.md"],
        validators: ["required_output_exists"],
        validator_commands: [longwriteCommand(["research", "repair-codebase-analysis", "."])],
        retry: { max_attempts: 2 },
      }),
      agentStage({
        id: "codebase_comparison_analysis",
        title: "Compare pinned repositories as software evidence",
        owner: "analyst",
        inputs: ["codebases/manifest.json", "evidence/codebase-analysis.json", "evidence/codebase-context.md"],
        optional_inputs: ["codebases/mentioned-repositories.json"],
        skills: ["codebases/manifest.json", "evidence/codebase-analysis.json", "evidence/codebase-context.md"],
        instructions: [
          "Write ONLY evidence/codebase-comparison.raw.json as {version:1,codebases:[{codebase_id,purpose,architecture_summary,license,extension_points,limitations,locators}],comparisons:[{dimension,codebase_ids,synthesis,locators}]}. Cover every pinned codebase exactly once. Use license:null when the pinned evidence does not establish a license.",
          "Every row must use exact locators copied from the validated architecture dossier/context. When two or more codebases are pinned, add at least one comparison that names all compared IDs and includes at least one exact locator from each. Compare purpose, component boundaries, interfaces, extension model, trust boundaries, or documented operational limitations—not stars, popularity, or inferred benchmark quality.",
          "codebases/mentioned-repositories.json is a bounded operator candidate list only. Do not treat an unpinned mentioned repository as evidence, add it to the comparison, recursively fetch it, or cite it.",
        ],
        outputs: ["evidence/codebase-comparison.raw.json", "evidence/codebase-comparison.json", "reports/codebase-comparison-repair.md"], validators: ["required_output_exists"],
        validator_commands: [longwriteCommand(["research", "repair-codebase-comparison", "."])], retry: { max_attempts: 2 },
      }),
    );
    next.stages.splice(searchPlanIndex + 1, 0, ...codebaseStages);
  }
  if (hasExperiment) {
    const outlineIndex = next.stages.findIndex((stage) => stage.id === "outline");
    if (outlineIndex < 0) throw new Error("empirical LongWrite mode requires an outline stage");
    // The audited bundle is IMPORTED into the workspace before anything
    // declares it. `../experiment/results/experiment-manifest.json` is a path
    // outside the workspace, and IR v2 rejects it as an input — correctly: a
    // unit that declares a parent-relative read is a unit whose isolated copy
    // cannot be built. The external location is an argument to the import
    // command, and what the workflow declares is where the import puts it.
    next.stages.splice(outlineIndex, 0, scriptStage({
      id: "experiment_import", title: "Import the audited experiment bundle into the workspace",
      owner: "result-auditor",
      kind: "mutation",
      owns: ["experiments/**"],
      writes: ["experiments/longexperiment-manifest.json", "experiments/artifact-bundle.json"],
      corrective_capability: "operator",
      outputs: ["experiments/longexperiment-manifest.json", "experiments/artifact-bundle.json"],
      validators: ["required_output_exists"], runtime: "script",
      command: longwriteCommand([
        "research", "import-experiment", ".", "--manifest", policy.experiment!.manifestPath!,
      ]),
      instructions: [
        "Copy the audited LongExperiment manifest, results and figures into experiments/ so every later stage reads a workspace-relative, checksum-verified copy rather than a path outside the workspace.",
      ],
    }), scriptStage({
      id: "experiment_evidence_prepare", title: "Verify audited experiment evidence", owner: "result-auditor",
      inputs: ["experiments/longexperiment-manifest.json", "experiments/artifact-bundle.json"],
      optional_inputs: hasCodebases ? ["codebases/manifest.json"] : [],
      outputs: ["experiments/verification.json", "evidence/experiment-packets.json"], validators: ["required_output_exists"], runtime: "script",
      command: longwriteCommand(["research", "prepare-experiment", "."]),
      instructions: ["Verify the full LongExperiment result contract, trial records, result and imported-artifact checksums, and any configured repository revision binding before exposing empirical evidence to writers or reviewers."],
    }));
  }
  // New workspaces opt in through longwrite.yaml. Existing alpha workspaces
  // keep their prior semantics until the operator explicitly enables it.
  // Seed is an offline metadata fixture, not a paper corpus. Do not pretend
  // it can satisfy a full-text semantic contract during a free dry run.
  if (policy?.semanticScreenEnabled && provider !== "seed") {
    const classifyIndex = next.stages.findIndex((stage) => stage.id === "classify");
    const evidenceIndex = next.stages.findIndex((stage) => stage.id === "evidence_index");
    if (classifyIndex < 0 || evidenceIndex < 0) throw new Error("auto_research_agentic requires classify and evidence_index stages for semantic screening");
    const semanticStages: Array<Record<string, unknown>> = [
      scriptStage({
        id: "semantic_candidate_select",
        title: "Select bounded abstract-screening candidates",
        owner: "analyst",
        inputs: ["sources/classified_sources.jsonl", "sources/search-plan.json"],
        outputs: ["sources/semantic-screening-candidates.json", "sources/metadata-classified_sources.jsonl"],
        validators: ["required_output_exists"], runtime: "script",
        command: longwriteCommand(["research", "select-semantic-candidates", "."]),
      }),
      agentStage({
        id: "semantic_screen",
        title: "Screen bounded candidates from titles and abstracts",
        owner: "analyst",
        inputs: ["sources/semantic-screening-candidates.json"],
        skills: ["sources/semantic-screening-candidates.json"],
        instructions: [
          "Read only the bounded candidate metadata in sources/semantic-screening-candidates.json. Write ONLY sources/semantic-screening.json as {version:1,screenings:[{source_id,taxonomy_cells,chapter_role,semantic_relevance,rationale,recommended_depth,fulltext_priority}]}.",
          "This is abstract-level semantic triage, not a claim-evidence judgment. Assess every candidate; source_id and taxonomy_cells must come from the supplied artifact/configuration. Do not invent findings, quotes, pages, venues, acceptance status, or source IDs.",
          "Use these exact enums: chapter_role is protagonist, comparison, background, or exclude; semantic_relevance is high, medium, or low; recommended_depth is A, B, C, or D (use D—not none—for excluded material); fulltext_priority is the JSON boolean true or false (never high, medium, low, null, or a string). An excluded source must set fulltext_priority false. Use A/B only when the abstract indicates a central/comparative role; final A/B still requires validated full-text evidence.",
        ],
        outputs: ["sources/semantic-screening.json", "reports/semantic-screen-repair.md"], validators: ["required_output_exists"],
        validator_commands: [longwriteCommand(["research", "repair-semantic-screen", "."])],
        retry: { max_attempts: 2 },
      }),
    ];
    next.stages.splice(classifyIndex + 1, 0, ...semanticStages);
    // Core-source count is meaningful only after provisional metadata A/B has
    // been reconciled with the evidence packet contract. Keep all broad
    // retrieval stages ahead of screening, but measure corpus gates on the
    // final classification that the manuscript will actually use.
    const corpusGateIndex = next.stages.findIndex((stage) => stage.id === "corpus_gates");
    const corpusGate = corpusGateIndex >= 0 ? next.stages.splice(corpusGateIndex, 1)[0] : undefined;
    const refreshedEvidenceIndex = next.stages.findIndex((stage) => stage.id === "evidence_index");
    next.stages.splice(refreshedEvidenceIndex + 1, 0,
      scriptStage({
        id: "source_evidence_candidate_select",
        title: "Select approved full-text sources for claim extraction",
        owner: "source-curator", inputs: ["sources/semantic-screening.json", "fulltext/manifest.json", "sources/classified_sources.jsonl"],
        outputs: ["sources/source-evidence-candidates.json"], validators: ["required_output_exists"], runtime: "script",
        command: longwriteCommand(["research", "select-source-evidence-candidates", "."]),
      }),
      scriptStage({
        id: "comparison_registry",
        title: "Refresh the comparison-dimension vocabulary",
        owner: "analyst",
        inputs: [],
        optional_inputs: ["evidence/active-validated-source-evidence.json", "evidence/validated-source-evidence.json", "evidence/source-packets.json"],
        outputs: ["evidence/comparison-dimensions.json", "reports/comparison-dimensions.md"],
        validators: ["required_output_exists"], runtime: "script",
        command: longwriteCommand(["research", "comparison-registry", "."]),
      }),
      sourceEvidenceExtractStage({ prefix: "" }, {
        title: "Extract source-level evidence from retrieved full text",
        instructions: [
          "Read only the approved candidates and their retrieved full-text evidence. Write ONLY evidence/source-packets.json as {version:1,packets:[{source_id,recommended_depth,claims:[{claim,supporting_excerpt,locator,comparison_dimensions,limitations}]}]}. comparison_dimensions must reuse a label from evidence/comparison-dimensions.json whenever one fits: a shared label is what lets two sources be recognized as being on the same axis, and an axis only one source names is that source's framing rather than a comparison. Write a new label only when none fits; it is recorded as a proposal and joins the vocabulary once a second source independently names it. Do not restate a claim as a dimension — a dimension is the axis, not the finding.",
          "Create packets only for sources listed in sources/source-evidence-candidates.json. supporting_excerpt must copy an exact contiguous run of at least four normalized words from the local retrieved full text; locator identifies its section/paragraph. Faithfully summarize supported claims, comparison dimensions, and limitations. Do not invent findings, quotes, page numbers, experiments, or sources.",
          "A-level recommendation needs at least two independently useful supported claims; B needs at least one. Omit a source rather than fabricate support. Producing no packet at all is an acceptable, honest outcome; a later deterministic stage decides whether the corpus is sufficient. The certification stage re-checks every excerpt against the retrieved text and controls final A/B depth.",
          ...evidenceDomainInstructions,
        ],
      }),
      certifySourceEvidenceStage({ prefix: "" }),
      finalizeEvidenceDepthStage({ prefix: "" }, {
        title: "Finalize citation depth from semantic and full-text evidence",
        withCitationPlan: false,
      }),
      // Depths are final here, so this is the earliest point a release gate can
      // be shown to be already out of reach — and the last one before drafting
      // spends a manuscript's worth of work against a target nothing can meet.
      scriptStage({
        id: "gate_reachability",
        title: "Report which release gates the classified corpus can still satisfy",
        owner: "analyst", inputs: ["sources/classified_sources.jsonl"],
        optional_inputs: ["outline.json"],
        outputs: ["reports/gate-reachability.md", "reports/gate-reachability.json"],
        validators: ["required_output_exists"], runtime: "script",
        command: longwriteCommand(["research", "gate-reachability", "."]),
      }),
      scriptStage({
        id: "corpus_gate_assessment",
        title: "Measure final evidence-backed corpus coverage before recovery",
        owner: "source-curator", inputs: ["sources/classified_sources.jsonl", "sources/search-plan.json"],
        outputs: ["reports/corpus-gates.json", "reports/corpus-gates.md", "reports/metrics.json"], validators: ["required_output_exists"], runtime: "script",
        command: longwriteCommand(["research", "corpus-gates", ".", "--advisory"]),
      }),
      loopStage({
        id: "corpus_evidence_recovery_loop",
        title: "Recover missing validated core evidence before outlining",
        max_rounds: 2,
        stop_when: "corpus_gate_pass >= 1",
        on_exhaustion: "fail",
        stages: [
          agentStage({
            id: "corpus_recovery_plan",
            title: "Plan one bounded evidence recovery from failed corpus gates",
            owner: "analyst", when: "corpus_gate_pass < 1",
            inputs: ["reports/corpus-gates.json", "reports/corpus-gates.md", "sources/semantic-screening.json", "fulltext/manifest.json", "reports/evidence-depth-finalization.md"],
            skills: ["reports/corpus-gates.md", "sources/semantic-screening.json", "sources/source-evidence-candidates.json", "fulltext/manifest.json", "reports/evidence-depth-finalization.md"],
            instructions: [
              "Read the failed deterministic corpus-gate report and the current semantic/full-text evidence records. Write ONLY reports/corpus-recovery-plan.json as an AgenticActionPlan object: {version:1,findings:[{id,severity,summary}],actions:[{id,tool,finding_ids,rationale,acceptance_criteria:[{metric,target,scope?}]}]}.",
              "Select exactly one action: tool=targeted_research_expansion. Its finding_ids may name only failed IDs from reports/corpus-gates.json. It must include core_sources with target at least the configured gate. Diagnose why potential A/B sources failed to become evidence-backed (taxonomy coverage, semantic triage, open full-text availability, or insufficient support), and name focused retrieval terms/venues/source types in the finding summary so the bounded deterministic expansion can derive queries.",
              "Do not lower any gate, widen scope into generic bibliography growth, invent sources/claims/URLs, or select outline/prose/visual actions. This is a two-round evidence recovery, not a request to draft the paper.",
            ],
            outputs: ["reports/corpus-recovery-plan.json"], validators: ["required_output_exists"],
            validator_commands: [longwriteCommand(["research", "repair-corpus-recovery-plan", "."])], retry: { max_attempts: 2 },
          }),
          scriptStage({
            id: "corpus_recovery_expand",
            title: "Expand research through the validated recovery plan",
            owner: "source-curator", when: "corpus_gate_pass < 1",
            inputs: ["reports/corpus-recovery-plan.json"], outputs: ["reports/research-expansion.md", "sources/semantic-screening-candidates.json"], validators: ["required_output_exists"], runtime: "script",
            command: longwriteCommand(["research", "expand", ".", "--action-plan", "reports/corpus-recovery-plan.json"]),
          }),
          agentStage({
            id: "corpus_recovery_semantic_screen",
            title: "Re-screen expanded candidates for evidence recovery",
            owner: "analyst", when: "corpus_gate_pass < 1",
            inputs: ["sources/semantic-screening-candidates.json"], skills: ["sources/semantic-screening-candidates.json", "reports/corpus-gates.md"],
            instructions: [
              "Read only the bounded candidate metadata and current corpus-gate report. Write ONLY sources/semantic-screening.json as {version:1,screenings:[{source_id,taxonomy_cells,chapter_role,semantic_relevance,rationale,recommended_depth,fulltext_priority}]}. Reassess every supplied candidate using title/abstract evidence.",
              "Use exactly: chapter_role protagonist|comparison|background|exclude; semantic_relevance high|medium|low; recommended_depth A|B|C|D; fulltext_priority true|false. Prioritize open, directly relevant sources that can close the named gate, but do not promote a source without abstract support. Final A/B still requires validated full-text evidence.",
            ],
            outputs: ["sources/semantic-screening.json", "reports/semantic-screen-repair.md"], validators: ["required_output_exists"],
            validator_commands: [longwriteCommand(["research", "repair-semantic-screen", "."])], retry: { max_attempts: 2 },
          }),
          scriptStage({
            id: "corpus_recovery_fulltext",
            title: "Ingest full text selected by recovered semantic screening",
            owner: "source-curator", when: "corpus_gate_pass < 1",
            inputs: ["sources/semantic-screening.json", "sources/classified_sources.jsonl"], outputs: ["fulltext/manifest.json"], validators: ["required_output_exists"], runtime: "script",
            command: longwriteCommand(["research", "fulltext", ".", "--max-sources", String(policy.fulltextMaxSources), ...(policy.allowPdfDownload === false ? ["--no-pdf-download"] : [])]),
          }),
          scriptStage({
            id: "corpus_recovery_evidence_index",
            title: "Rebuild the evidence index after corpus recovery",
            owner: "source-curator", when: "corpus_gate_pass < 1",
            inputs: ["fulltext/manifest.json"], outputs: ["evidence/chunks.jsonl", "evidence/index.sqlite"], validators: ["required_output_exists"], runtime: "script",
            command: longwriteCommand(["evidence", "index", "."]),
          }),
          scriptStage({
            id: "corpus_recovery_source_candidate_select",
            title: "Select recovered full-text sources for claim extraction",
            owner: "source-curator", when: "corpus_gate_pass < 1",
            inputs: ["sources/semantic-screening.json", "fulltext/manifest.json", "sources/classified_sources.jsonl"], outputs: ["sources/source-evidence-candidates.json"], validators: ["required_output_exists"], runtime: "script",
            command: longwriteCommand(["research", "select-source-evidence-candidates", "."]),
          }),
          sourceEvidenceExtractStage({ prefix: "corpus_recovery_", when: "corpus_gate_pass < 1" }, {
            title: "Extract validated evidence from recovered full text",
            instructions: [
              "Write ONLY evidence/source-packets.json as {version:1,packets:[{source_id,recommended_depth,claims:[{claim,supporting_excerpt,locator,comparison_dimensions,limitations}]}]}. Use only supplied candidate IDs and exact contiguous excerpts of at least four normalized words from local retrieved full text. Omit unsupported sources; do not invent claims, pages, results, or citations. comparison_dimensions must reuse a label from evidence/comparison-dimensions.json whenever one fits: a shared label is what lets two sources be recognized as being on the same axis, and an axis only one source names is that source's framing rather than a comparison. Write a new label only when none fits; it is recorded as a proposal and joins the vocabulary once a second source independently names it. Do not restate a claim as a dimension — a dimension is the axis, not the finding.",
              "A-level recommendation needs at least two independently useful supported claims; B needs at least one. Explain comparison dimensions and limitations faithfully so the deterministic certification stage can finalize citation depth. Evidence certified in an earlier round is already retained by the certification stage; this round only has to add what is genuinely new.",
              ...evidenceDomainInstructions,
            ],
          }),
          certifySourceEvidenceStage({ prefix: "corpus_recovery_", when: "corpus_gate_pass < 1" }),
          finalizeEvidenceDepthStage({ prefix: "corpus_recovery_", when: "corpus_gate_pass < 1" }, {
            title: "Finalize recovered citation depth from validated evidence",
            withCitationPlan: false,
          }),
          scriptStage({
            id: "corpus_recovery_assessment",
            title: "Re-measure corpus gates after evidence recovery",
            owner: "source-curator", inputs: ["sources/classified_sources.jsonl", "sources/search-plan.json"],
            outputs: ["reports/corpus-gates.json", "reports/corpus-gates.md", "reports/metrics.json"], validators: ["required_output_exists"], runtime: "script",
            command: longwriteCommand(["research", "corpus-gates", ".", "--advisory"]),
          }),
        ],
      }),
      ...(corpusGate ? [corpusGate] : []),
      // The truthful stop. Recovery has had its bounded rounds by here; if
      // nothing is citable, drafting is refused with a reason rather than
      // producing a manuscript whose citations nothing was read from.
      evidenceSufficiencyStage(),
    );
  }
  if (policy?.outlineReviewEnabled && policy?.semanticScreenEnabled && provider !== "seed") {
    const outline = next.stages.find((stage) => stage.id === "outline");
    const surveyContract = next.stages.find((stage) => stage.id === "survey_contract");
    const structureAudit = next.stages.find((stage) => stage.id === "structure_audit");
    if (!outline || !surveyContract || !structureAudit) throw new Error("agentic outline review requires outline, survey_contract, and structure_audit stages");
    // The original outline approval occurs too early for an evidence-aware
    // critique. The final approval gate below is the only human pause.
    outline.requires_human_approval = false;
    outline.inputs = [...new Set([...(outline.inputs as string[]), "evidence/source-packets.json", "evidence/active-validated-source-evidence.json", "reports/corpus-gates.md"])];
    outline.optional_inputs = [...new Set([...((outline.optional_inputs as string[] | undefined) ?? []), "sources/semantic-screening.json", "reports/evidence-depth-finalization.md"])];
    outline.skills = [...new Set([...((outline.skills as string[] | undefined) ?? []), "evidence/source-packets.json", "evidence/active-validated-source-evidence.json", "reports/corpus-gates.md", "sources/semantic-screening.json"])];
    outline.instructions = [
      ...((outline.instructions as string[] | undefined) ?? []),
      "Use evidence/active-validated-source-evidence.json as the citation-ready cumulative deep-reading dossier; it contains exactly the current A/B classified sources with validated packets. evidence/source-packets.json is only the latest working round. Organize sections around supported contributions, comparisons, tensions, and limitations rather than bibliography order. Do not claim to have read or synthesize a source beyond its supplied validated packet.",
      "For every substantive outline section, select source_ids that can support its intended argument and make the section purpose state the comparative or analytical question it resolves. Preserve explicit taxonomy coverage and leave unresolved evidence gaps visible rather than papering them over.",
    ];
    // Run an initial assessment before the repair loop.  A loop whose body is
    // review -> score -> revise has an off-by-one budget: its last revision is
    // never reviewed before the loop exhausts.  Here `max_rounds` means repair
    // attempts.  Every repair is followed by fresh audits, review, and a
    // script-owned readiness score.
    next.stages = next.stages.filter((stage) => stage.id !== "survey_contract" && stage.id !== "structure_audit");
    const outlineIndex = next.stages.findIndex((stage) => stage.id === "outline");
    const outlineSurveyContract = scriptStage({
      ...surveyContract,
      id: "outline_initial_survey_contract",
      title: "Audit initial outline survey contract",
      runtime: "script",
      command: longwriteCommand(["research", "survey-contract", "."]),
    });
    const outlineStructureAudit = scriptStage({
      ...structureAudit,
      id: "outline_initial_structure_audit",
      title: "Audit initial outline structure",
      runtime: "script",
      command: longwriteCommand(["review", "structure", "."]),
    });
    const outlineReview = agentStage({
      id: "outline_initial_review",
      title: "Critique initial outline against source evidence",
      owner: "skeptical-reviewer",
      // The structure audit is skipped by the fast workflow profile, so its
      // report is optional here. Requiring it made every fast-profile
      // survey fail workflow validation before a single stage ran.
      inputs: ["outline.md", "outline.json", "reports/survey-contract.md", "evidence/source-packets.json", "evidence/active-validated-source-evidence.json", "sources/classified_sources.jsonl"],
      optional_inputs: ["reports/structure-audit.md", "sources/semantic-screening.json", "reports/corpus-gates.md", "feedback/outline-revision.md"],
      skills: ["outline.json", "reports/survey-contract.md", "reports/structure-audit.md", "evidence/source-packets.json", "evidence/active-validated-source-evidence.json", "sources/classified_sources.jsonl", "reports/corpus-gates.md"],
      instructions: [
        "Write ONLY reviews/outline-review.json as {version:1,summary,strengths,findings:[{id,severity,category,summary,section_ids,source_ids}]}. severity is minor, major, or critical; category is scope, taxonomy, evidence, comparison, sequence, gap, or clarity.",
        "Review the outline as a research argument, not a table of contents. Use the citation-ready cumulative evidence dossier, not only the latest packet file or archival history. Check whether its taxonomy is mutually useful rather than a list, whether comparisons and limitations have a home, whether the sequence supports the stated contribution, and whether the chosen section source_ids have packet-backed support. Ground every named section/source in the supplied artifacts; do not invent papers, claims, sections, or experimental evidence.",
        "Use major or critical for a problem that blocks evidence-grounded drafting. Use no major/critical findings only when the deterministic audits pass and the outline can proceed to human approval.",
      ],
      outputs: ["reviews/outline-review.json", "reports/outline-review-repair.md"], validators: ["required_output_exists"],
      validator_commands: [longwriteCommand(["review", "repair-outline-review", "."])], retry: { max_attempts: 2 },
    });
    const outlineReadiness = scriptStage({
      id: "outline_initial_readiness_score",
      title: "Score initial deterministic outline readiness",
      owner: "analyst", inputs: ["reviews/outline-review.json", "reports/survey-contract.json"],
      optional_inputs: ["reports/structure-audit.json"],
      outputs: ["reports/outline-readiness.md", "reports/metrics.json"], validators: ["required_output_exists"], runtime: "script",
      command: longwriteCommand(["review", "score-outline-readiness", "."]),
    });
    const outlineRevise = agentStage({
      id: "outline_revise",
      title: "Revise outline from evidence-aware critique",
      owner: "outline-architect",
      inputs: ["project_brief.md", "outline.md", "outline.json", "reviews/outline-review.json", "reports/outline-readiness.md", "evidence/source-packets.json", "evidence/active-validated-source-evidence.json", "sources/classified_sources.jsonl"],
      optional_inputs: ["feedback/outline-revision.md", "sources/semantic-screening.json", "reports/corpus-gates.md"],
      skills: ["outline.json", "reviews/outline-review.json", "reports/survey-contract.md", "reports/structure-audit.md", "evidence/source-packets.json", "evidence/active-validated-source-evidence.json", "sources/classified_sources.jsonl"],
      instructions: [
        "Rewrite outline.md and outline.json to address every major/critical review finding with the smallest evidence-grounded structural change. Preserve valid sections when there are no blocking findings; do not add generic filler or a revision log to reader-facing outline artifacts.",
        "Every outline.json section must retain id, title, role, target_words, purpose, at least two keywords, and source_ids. Use only current classified source IDs. Keep the paper's organizing argument explicit: taxonomy, comparisons, limitations, and evidence gaps must be structurally visible before drafting begins.",
      ],
      outputs: ["outline.md", "outline.json"], validators: ["required_output_exists", "non_empty_markdown"], retry: { max_attempts: 2 },
    });
    const outlineLoop = loopStage({
      id: "outline_quality_loop",
      title: "Repair and re-audit the evidence-aware outline",
      max_rounds: policy.outlineReviewMaxRounds ?? 2,
      stop_when: "outline_readiness >= 1",
      on_exhaustion: "fail",
      stages: [
        { ...outlineRevise, when: "outline_readiness < 1" },
        { ...outlineSurveyContract, id: "outline_recheck_survey_contract", title: "Re-audit revised outline survey contract", when: "outline_readiness < 1" },
        { ...outlineStructureAudit, id: "outline_recheck_structure_audit", title: "Re-audit revised outline structure", when: "outline_readiness < 1" },
        { ...outlineReview, id: "outline_recheck_review", title: "Critique revised outline against source evidence", when: "outline_readiness < 1" },
        { ...outlineReadiness, id: "outline_recheck_readiness_score", title: "Score revised deterministic outline readiness", when: "outline_readiness < 1" },
      ],
    });
    const approval = scriptStage({
      id: "outline_approval_gate",
      title: "Human approval of re-audited outline",
      owner: "outline-architect",
      inputs: ["outline.md", "outline.json", "reports/outline-readiness.md", "reports/metrics.json"],
      outputs: ["reports/outline-approval.md"], validators: ["required_output_exists"], runtime: "script",
      command: longwriteCommand(["review", "outline-approval", "."]), requires_human_approval: policy.outlineApprovalMode === "human",
    });
    const citationPlan = scriptStage({
      id: "citation_plan",
      title: "Allocate finalized sources to approved outline sections",
      owner: "analyst",
      inputs: ["outline.json", "sources/classified_sources.jsonl"],
      outputs: ["sources/citation_plan.jsonl", "reports/citation-plan-repair.md"],
      validators: ["required_output_exists", "jsonl_parseable"],
      runtime: "script",
      command: longwriteCommand(["research", "repair-citation-plan", "."]),
    });
    next.stages.splice(outlineIndex + 1, 0, outlineSurveyContract, outlineStructureAudit, outlineReview, outlineReadiness, outlineLoop, approval, citationPlan);
  }
  const qualityLoop = next.stages.find((stage) => stage.id === "quality_loop");
  if (!qualityLoop || !Array.isArray(qualityLoop.stages)) {
    throw new Error("auto_research_agentic requires the base research quality_loop");
  }
  const children = qualityLoop.stages as Array<Record<string, unknown>>;
  const expand = children.find((stage) => stage.id === "expand_research");
  const revise = children.find((stage) => stage.id === "revise");
  const visualPlan = next.stages.find((stage) => stage.id === "visual_plan");
  if (!expand || !revise || !visualPlan) throw new Error("auto_research_agentic requires expand_research, revise, and visual_plan stages");

  // Decide analytical artifacts before any chapter is drafted. This gives the
  // LLM room to choose an evidence-backed formalization, comparison matrix,
  // timeline, or architecture diagram as an intellectual move; deterministic
  // builders later verify and render the chosen bounded form.
  if (policy?.semanticScreenEnabled && provider !== "seed") {
    const initialArtifactPlanner = agentStage({
      id: "initial_artifact_plan",
      title: "Choose evidence-aware artifacts before drafting",
      owner: "analyst",
      inputs: ["project_brief.md", "outline.md", "outline.json", "evidence/source-packets.json", "evidence/active-validated-source-evidence.json", "sources/classified_sources.jsonl", "evidence/coverage.json"],
      optional_inputs: ["sources/semantic-screening.json", "reports/corpus-gates.md", "reports/outline-readiness.md"],
      skills: ["project_brief.md", "outline.json", "evidence/source-packets.json", "evidence/active-validated-source-evidence.json", "sources/classified_sources.jsonl", "evidence/coverage.json"],
      instructions: [
        "Write ONLY reviews/artifact-plan.json as {version:1,intents:[{id,kind,rationale,section_id?,source_ids?,taxonomy_cell?,plot_metric?,experiment_hypothesis?,control?,acceptance_criteria:[{metric,target,scope?]}]}. It is a creative strategy record, not a request to write TeX, code, coordinates, dates, or results.",
        `Choose only source-grounded artifacts that materially improve the approved outline. kind is formalization, comparison_matrix, metadata_plot, timeline, architecture_diagram, taxonomy_recall, or empirical_pilot. A formalization must clarify a sourced definition, objective, comparison, or analytical claim; it is never decorative mathematics. A comparison_matrix or timeline requires a target section and at least three representative classified source IDs. ${architectureSourceRequirement} A metadata_plot uses publication_year, citation_depth, or venue and derives values from verified workspace metadata.`,
        "Every artifact must earn its place by helping a reader compare evidence, understand a mechanism, or evaluate a stated limitation. Do not select pipeline telemetry, source-inventory metadata, DOI/venue lists, packet-status fields, full-title lists, or a decorative chart merely to meet a count. Use an empty intents array when no analytical artifact is justified. The visual planner will turn selected intents into a strict source-bound figure-spec contract.",
        "empirical_pilot is legal only when research.paper_kind is empirical. It creates a preregistration request with hypothesis, control, and trial acceptance criterion; it never invents findings and does not render an empirical result plot until LongExperiment provides verified result data.",
        "Choose at most five intents. Do not invent source IDs, sections, taxonomy cells, numerical values, experimental results, or unsupported equations. Use an empty intents array when no artifact is justified.",
        ...selectedPaperProfile.promptOverlays.artifact,
      ],
      outputs: ["reviews/artifact-plan.json", "reports/artifact-plan-repair.md"], validators: ["required_output_exists"],
      validator_commands: [longwriteCommand(["review", "repair-artifact-plan", "."])], retry: { max_attempts: 2 },
    });
    const visualIndex = next.stages.findIndex((stage) => stage.id === "visual_plan");
    next.stages.splice(visualIndex, 0, initialArtifactPlanner);
    visualPlan.inputs = [...new Set([...(visualPlan.inputs as string[]), "reviews/artifact-plan.json"])];
    visualPlan.optional_inputs = [...new Set([...((visualPlan.optional_inputs as string[] | undefined) ?? []), "reports/artifact-plan-repair.md"])];
    visualPlan.skills = [...new Set([...((visualPlan.skills as string[] | undefined) ?? []), "reviews/artifact-plan.json", "evidence/source-packets.json", "evidence/active-validated-source-evidence.json"])];
    visualPlan.instructions = [
      ...((visualPlan.instructions as string[] | undefined) ?? []),
      "Read the validated pre-draft reviews/artifact-plan.json. Realize compatible intents in the declarative figure-spec contract: formalizations inform the named chapter writer; comparison_matrix becomes a source-bound table_specs entry; timeline becomes a source-bound timelines entry with dates derived from classified metadata; architecture_diagram informs concept_map. For table_specs.kind, use a compact identifier with letters, digits, hyphens, or underscores only (for example, comparison_matrix), never prose with spaces. Do not claim an empirical result plot without a verified LongExperiment result artifact.",
      "Keep every rendered text field within its cap so the build never rejects the plan: title at most 180 characters, caption at most 500, insight at most 800; concept_map node labels at most 48 and edge labels at most 36. Captions are one or two sentences, not a paragraph.",
    ];
    const draftSections = next.stages.find((stage) => stage.id === "draft_sections");
    if (draftSections && Array.isArray(draftSections.steps)) {
      // Verify each section's citations as it is drafted rather than batching
      // every URL into one check at the release gate. Batched verification
      // finds a systemic problem — a provider that rewrote its URLs, a run of
      // fabricated records — only after the whole manuscript exists, when the
      // work to redo is at its most expensive.
      const existingSteps = draftSections.steps as Array<Record<string, unknown>>;
      draftSections.steps = [
        ...existingSteps,
        scriptStage({
          id: "verify_section_citations",
          title: "Verify the sources this section cites",
          owner: "source-curator",
          inputs: ["sources/classified_sources.jsonl"],
          optional_inputs: ["chapters/{{item.id}}.md"],
          outputs: [`reports/source-verification-{{item.id}}.md`],
          validators: ["required_output_exists"], runtime: "script",
          command: longwriteCommand(["research", "verify", ".", "--section", "{{item.id}}", "--max-sources", "20"]),
        }),
      ];
      draftSections.steps = (draftSections.steps as Array<Record<string, unknown>>).map((raw) => {
        const step = raw as Record<string, unknown>;
        if (step.id !== "draft") return step;
        return {
          ...step,
          inputs: [...new Set([...(step.inputs as string[]), "reviews/artifact-plan.json"])],
          optional_inputs: [...new Set([...((step.optional_inputs as string[] | undefined) ?? []), "reports/artifact-plan-repair.md"])],
          skills: [...new Set([...((step.skills as string[] | undefined) ?? []), "reviews/artifact-plan.json", "evidence/source-packets.json", "evidence/active-validated-source-evidence.json"])],
          instructions: [
            ...((step.instructions as string[] | undefined) ?? []),
            "Read only the pre-draft artifact intents that name this section. If a validated formalization is selected, decide its exact source-grounded notation from the evidence packet, define every symbol nearby, and omit it if a useful formalization cannot be supported. Do not add arbitrary mathematics. Explain nearby planned figures/tables in prose, but leave their labels, captions, data, and placement to the artifact builder.",
          ],
        };
      });
    }
  }

  // Removing the artifact quotas left the planner a prohibition with no
  // affordance: a long list of what not to select, and nothing showing where a
  // comparison would be justified. This restores the affordance as evidence
  // rather than as a number — it emits no target and cannot fail.
  const stallStatus = scriptStage({
    id: "stall_status",
    title: "Decide whether this round must change the frame",
    owner: "analyst",
    inputs: [],
    optional_inputs: ["reports/score-history.json", "reports/metrics.json"],
    outputs: ["reports/stall-status.md", "reports/stall-status.json"],
    validators: ["required_output_exists"], runtime: "script",
    command: longwriteCommand(["research", "stall-status", "."]),
  });

  const directionMemory = scriptStage({
    id: "direction_memory",
    title: "Record the artifact directions this loop has already tried",
    owner: "analyst",
    inputs: [],
    optional_inputs: ["reviews/artifact-plan.json", "reports/directions-tried.json"],
    outputs: ["reports/directions-tried.md", "reports/directions-tried.json"],
    validators: ["required_output_exists"], runtime: "script",
    command: longwriteCommand(["research", "direction-memory", "."]),
  });

  const comparisonOpportunities = scriptStage({
    id: "comparison_opportunities",
    title: "Report where validated evidence sits and what the visual plan serves",
    owner: "analyst",
    inputs: ["outline.json"],
    optional_inputs: ["evidence/active-validated-source-evidence.json", "evidence/validated-source-evidence.json", "figures/manifest.json", "figures/placement-plan.json"],
    outputs: ["reports/comparison-opportunities.md", "reports/comparison-opportunities.json"],
    validators: ["required_output_exists"], runtime: "script",
    command: longwriteCommand(["research", "comparison-opportunities", "."]),
  });

  const artifactPlanner = agentStage({
    id: "artifact_plan",
    title: "Choose source-grounded analytical artifacts",
    owner: "analyst",
    inputs: ["reviews/scorecard.json", "reports/evidence-audit.md", "outline.json", "sources/classified_sources.jsonl", "reports/comparison-opportunities.md", "reports/directions-tried.md"],
    optional_inputs: ["reports/metrics.json", "evidence/coverage.json", "feedback/user-feedback.md"],
    skills: ["reviews/scorecard.json", "reports/evidence-audit.md", "outline.json", "sources/classified_sources.jsonl", "evidence/coverage.json", "reports/comparison-opportunities.md", "reports/directions-tried.md"],
    instructions: [
      "Read the review evidence and decide whether an additional analytical artifact would materially improve this paper. Write ONLY reviews/artifact-plan.json; use an empty intents array when no artifact is justified. Never use a count target to justify pipeline telemetry, source inventories, venue/DOI lists, packet-status fields, full-title lists, or decorative charts.",
      "reports/comparison-opportunities.md lists, per outline section, the sources carrying validated evidence packets, the taxonomy cells they span, the limitations they record, the comparison dimensions their claims name verbatim, and which artifacts the manuscript already carries there. Read it before deciding. A section holding several packet-backed sources across multiple taxonomy cells with no artifact is where a comparison is most likely to earn its place; a section already served needs no second artifact. It is an observation, never a target: there is no correct number of artifacts, a section may be better served by prose, and an artifact the listed evidence does not support is exactly the failure this report exists to prevent. Judge the dimensions yourself — they are free text, so two sources can name the same axis in different words, and only some of them are worth a table.",
      `The current artifact-plan contract additionally permits timeline and architecture_diagram intents. A timeline needs a target section and at least three classified source IDs; an architecture diagram follows this profile's requirement: ${architectureSourceRequirement} The visual renderer derives dates from metadata and never accepts handwritten coordinates or result values.`,
      "Schema: {version:1,intents:[{id,kind,rationale,section_id?,source_ids?,taxonomy_cell?,plot_metric?,experiment_hypothesis?,control?,acceptance_criteria:[{metric,target,scope?}]}]}. kind is formalization, comparison_matrix, metadata_plot, timeline, architecture_diagram, taxonomy_recall, or empirical_pilot.",
      "Formalization is a request for the chapter writer to introduce a compact definition/objective with locally defined symbols; it requires a target section and supporting classified source ids. Do not request decorative mathematics.",
      `comparison_matrix requires representative source ids. metadata_plot must select publication_year, citation_depth, or venue and a target section; its renderer derives values only from verified workspace metadata. timeline requires a target section and at least three classified source ids; its renderer derives dates and labels only from verified workspace metadata. ${architectureSourceRequirement} taxonomy_recall must name one configured taxonomy cell and target woven A/B evidence.`,
      "empirical_pilot is legal only when research.paper_kind is empirical. It must state a hypothesis, control, and trial acceptance criterion. It creates a preregistration request only; LongWrite does not execute an experiment until the configured LongExperiment integration is available.",
      "Choose at most five intents. Do not invent source ids, sections, taxonomy cells, commands, experimental results, or plot values.",
      ...selectedPaperProfile.promptOverlays.artifact,
    ],
    outputs: ["reviews/artifact-plan.json", "reports/artifact-plan-repair.md"],
    validators: ["required_output_exists"],
    validator_commands: [longwriteCommand(["review", "repair-artifact-plan", "."])],
    retry: { max_attempts: 2 },
  });
  const planner = agentStage({
    id: "action_plan",
    title: "Plan bounded remediation actions",
    owner: "analyst",
    inputs: ["reviews/scorecard.json", "reports/evidence-audit.md", "reviews/artifact-plan.json", "reports/stall-status.md"],
    optional_inputs: ["reports/metrics.json", "feedback/user-feedback.md", "reports/claim-gate.md", "reports/artifact-plan-repair.md"],
    skills: ["reviews/scorecard.json", "reports/metrics.json", "reports/evidence-audit.md", "feedback/user-feedback.md", "reports/claim-gate.md", "reviews/artifact-plan.json", "reports/stall-status.md"],
    instructions: [
      "Read the review evidence and write ONLY reviews/action-plan.json. Do not wrap it in Markdown or an array.",
      "reports/stall-status.md decides which tools are eligible this round, from recorded scores rather than from your own judgment of progress. When its posture is `structural`, several rounds have already failed to beat the best score, and every action you emit must use a tool it lists as eligible — repeating prose or visual revision would run a shape that has demonstrably not worked. Pivot the structure, not the tactics: change the outline's frame or the evidence the paper rests on. When the posture is `escalate`, say so plainly in the findings: the binding constraint is likely outside what this loop can change.",
      "reviews/artifact-plan.json is the validated creative strategy. Route every selected intent to the smallest compatible action; do not discard a validated formalization, comparison, metadata plot, timeline, architecture diagram, or taxonomy recall merely because it is not a fixed stage.",
      "Schema: {version:1,findings:[{id,severity,summary}],actions:[{id,tool,finding_ids,rationale,acceptance_criteria:[{metric,operator,target,scope?}]}]}. operator is at_least, at_most, or equals. Every action needs at least one measurable criterion.",
      // Generated from the registries rather than restated beside them: a
      // second copy of a policy drifts the moment either side changes, and
      // the old mitigation was a test policing the drift.
      ...renderPlannerInstructions(),
      "Select reopen_outline only when incremental chapter revision cannot address the review finding. Its rationale must name the defective organizing claim and evidence-backed replacement. It may co-occur with targeted_research_expansion: the dispatcher refreshes and validates the literature before it reopens the outline in the same bounded round.",
      "If one finding spans prose and an artifact, split it into two findings (or attach the same finding id to both actions) and keep each action rationale within that action's declared outputs. Do not ask a prose action to hand off uneditable work as a blocker.",
      "Select each tool at most once per plan. Combine all findings owned by the same tool into that tool's single action; its output contract is shared across those findings.",
      "Every action must name at least one finding id and at least one quantitative acceptance criterion. Select the smallest sufficient set; do not invent commands, paths, tool ids, or model settings.",
      "If a finding requires an operator decision, select request_operator_clarification as the ONLY action. Put the exact question in its rationale; never guess the answer.",
    ],
    outputs: ["reviews/action-plan.json", "reports/action-plan-repair.md"],
    validators: ["required_output_exists"],
    validator_commands: [longwriteCommand(["review", "repair-action-plan", "."])],
    retry: { max_attempts: 2 },
  });
  const splitActionPlan = scriptStage({
    id: "action_plan_split",
    title: "Order remediation actions by evidence dependency",
    owner: "analyst",
    inputs: ["reviews/action-plan.json"],
    outputs: ["reviews/research-action-plan.json", "reviews/outline-action-plan.json", "reviews/revision-action-plan.json", "reports/action-plan-split.md"],
    validators: ["required_output_exists"], runtime: "script",
    command: longwriteCommand(["review", "split-action-plan", "."]),
  });
  const experimentIntent = agentStage({
    id: "experiment_intent",
    title: "Request bounded experimental evidence without executing it",
    owner: "analyst",
    when: "empirical_intent_requested >= 1",
    inputs: ["reviews/artifact-plan.json", "reviews/action-plan.json", "sources/classified_sources.jsonl"],
    outputs: ["experiments/intent.json"],
    instructions: [
      "Write ONLY experiments/intent.json when a validated empirical_pilot artifact intent requires new evidence. It is a request, not an execution plan.",
      "Use the ExperimentIntent schema: version, id, research_question, hypothesis, evidence_role, study_kind, rationale, literature_source_ids, factors, metrics, replication, expected_artifacts, maximum_budget, limitations. Do not include code, commands, credentials, results, or a claim that an experiment ran.",
    ],
    validators: ["required_output_exists"],
    retry: { max_attempts: 2 },
  });
  // Every dispatcher DERIVED from the phase table: its plan path, the
  // capabilities it accepts and its action ceiling all come from the same place
  // the splitter reads. Written out by hand, the splitter wrote a file one
  // dispatcher never read, another dispatcher allowed a capability the splitter
  // never routed to it, and a ceiling of one rejected a whole plan the moment a
  // phase legitimately needed two actions.
  const dispatchFor = (phase: PhaseId, extra: Record<string, unknown> = {}): Record<string, unknown> => {
    const route = phaseOf(capabilitiesOfPhase(phase)[0]!);
    const capabilities = capabilitiesOfPhase(phase);
    return {
      type: "action_dispatch",
      id: route.dispatchId,
      title: route.title,
      owner: "analyst",
      plan_path: route.planPath,
      allowed_actions: capabilities,
      // Dispatch instances are isolated by capability, objective, and scope.
      // A phase may therefore have several legal actions for one capability;
      // the kernel serializes overlapping envelopes rather than rejecting the
      // later objective at its admission boundary.
      max_actions: 20,
      outputs: [route.reportPath],
      ...extra,
    };
  };
  const researchDispatch = dispatchFor("research", { continue_on_recoverable_failure: true });
  const outlineDispatch = dispatchFor("outline");
  // A tier name the workflow never defined is rejected by the engine, and a
  // logical tier is only expressible where the manifest declares one. Where it
  // does not, the template's tier is simply not applied — inventing a tier
  // entry here would put a model choice in the compiler that the manifest
  // never made.
  const declaredTiers = new Set(Object.keys((next.model_tiers as Record<string, unknown> | undefined) ?? {}));

  const revisionDispatch = dispatchFor("revision", {
    // The dispatch protocol. Each of these is a declared transition rather
    // than a `when` expression over an invented variable: `diagnose_requested`
    // and `unreachable_objectives` were domain concepts the kernel never
    // defined, so a guard on them could only ever make a phase look skipped.
    materializer: longwriteCommand(["research", "materialize-action", "."]),
    verdict_inputs: ["reports/reachability-verdict.json"],
    cost_probe: longwriteCommand(["research", "cost-probe", "."]),
    on_diagnose: "diagnose_objective",
  });
  // Records whether a targeted_research_expansion was actually dispatched this
  // round, as the numeric metric `research_expansion_dispatched`. The evidence
  // refresh block below is gated on it so the runtime SKIPS those stages when
  // no expansion ran — instead of asking a model to "preserve" an unchanged
  // declared output, which the freshness check rejects as stale and which
  // wastes a full model turn per round before self-healing on retry.
  const dispatchMetrics = scriptStage({
    id: "quality_dispatch_metrics",
    title: "Record which recovery work changes evidence or manuscript claims",
    owner: "source-curator",
    inputs: ["reports/action-dispatch-research.json", "reviews/revision-action-plan.json"],
    outputs: ["reports/metrics.json"],
    validators: ["required_output_exists"],
    runtime: "script",
    command: longwriteCommand(["research", "dispatch-metrics", "."]),
  });
  // A selected expansion changes the candidate corpus after the initial
  // semantic/full-text bridge has completed.  Replay that bridge inside each
  // bounded quality round so review-driven recall cannot leave new sources
  // metadata-only.  Every stage is gated on research_expansion_dispatched: when
  // no expansion was dispatched the whole block is skipped, so the LLM stages
  // only ever run when they genuinely must produce a fresh artifact.
  const evidenceRefreshStages: Array<Record<string, unknown>> = (policy?.semanticScreenEnabled && provider !== "seed" ? [
    agentStage({
      id: "quality_semantic_screen",
      title: "Refresh abstract screening after a selected evidence expansion",
      owner: "analyst",
      inputs: ["reports/action-dispatch-research.json", "sources/semantic-screening-candidates.json"],
      optional_inputs: ["sources/semantic-screening.json", "reports/research-expansion.md"],
      skills: ["reports/action-dispatch-research.json", "sources/semantic-screening-candidates.json", "sources/semantic-screening.json", "reports/research-expansion.md"],
      instructions: [
        "A targeted_research_expansion was dispatched this round (this stage runs only then). Re-screen every current bounded candidate from titles and abstracts and write ONLY sources/semantic-screening.json as {version:1,screenings:[{source_id,taxonomy_cells,chapter_role,semantic_relevance,rationale,recommended_depth,fulltext_priority}]}.",
        "This is abstract-level semantic triage, not a claim-evidence judgment. Assess only supplied candidate source IDs and configured taxonomy cells. Do not invent claims, quotations, pages, venues, acceptance status, or source IDs. Use exactly: chapter_role protagonist|comparison|background|exclude; semantic_relevance high|medium|low; recommended_depth A|B|C|D (D, never none); and fulltext_priority true|false as a JSON boolean. Final A/B depth still requires retrieved full text and validated source evidence.",
      ],
      outputs: ["sources/semantic-screening.json", "reports/semantic-screen-repair.md"], validators: ["required_output_exists"],
      validator_commands: [longwriteCommand(["research", "repair-semantic-screen", "."])],
      retry: { max_attempts: 2 },
    }),
    scriptStage({
      id: "quality_fulltext_refresh",
      title: "Ingest full text selected by refreshed semantic screening",
      owner: "source-curator", inputs: ["sources/semantic-screening.json", "sources/classified_sources.jsonl"],
      outputs: ["fulltext/manifest.json"], validators: ["required_output_exists"], runtime: "script",
      command: longwriteCommand(["research", "fulltext", ".", "--max-sources", String(policy.fulltextMaxSources), ...(policy.allowPdfDownload === false ? ["--no-pdf-download"] : [])]),
    }),
    scriptStage({
      id: "quality_evidence_index_refresh",
      title: "Rebuild local evidence index from refreshed full text",
      owner: "source-curator", inputs: ["fulltext/manifest.json"],
      outputs: ["evidence/chunks.jsonl", "evidence/index.sqlite"], validators: ["required_output_exists"], runtime: "script",
      command: longwriteCommand(["evidence", "index", "."]),
    }),
    scriptStage({
      id: "quality_source_evidence_candidate_select",
      title: "Select refreshed full-text sources for claim extraction",
      owner: "source-curator", inputs: ["sources/semantic-screening.json", "fulltext/manifest.json", "sources/classified_sources.jsonl"],
      outputs: ["sources/source-evidence-candidates.json"], validators: ["required_output_exists"], runtime: "script",
      command: longwriteCommand(["research", "select-source-evidence-candidates", "."]),
    }),
    sourceEvidenceExtractStage({ prefix: "quality_" }, {
      title: "Refresh source-level evidence packets after an expansion",
      extraInputs: ["reports/action-dispatch-research.json"],
      instructions: [
        "A targeted_research_expansion was dispatched this round (this stage runs only then). Write ONLY evidence/source-packets.json as {version:1,packets:[{source_id,recommended_depth,claims:[{claim,supporting_excerpt,locator,comparison_dimensions,limitations}]}]} for the current approved full-text candidates. comparison_dimensions must reuse a label from evidence/comparison-dimensions.json whenever one fits: a shared label is what lets two sources be recognized as being on the same axis, and an axis only one source names is that source's framing rather than a comparison. Write a new label only when none fits; it is recorded as a proposal and joins the vocabulary once a second source independently names it. Do not restate a claim as a dimension — a dimension is the axis, not the finding.",
        "Every supporting_excerpt must be an exact contiguous excerpt of at least four normalized words from local retrieved full text. Create packets only for the supplied candidate IDs, faithfully state limitations, and omit unsupported sources rather than fabricating support. A-level recommendation needs at least two independently useful claims; B needs at least one. Evidence certified in an earlier round is already retained by the certification stage; do not restate it to keep a count up.",
        ...evidenceDomainInstructions,
      ],
    }),
    // Checkpoint backfill is deliberately NOT scheduled here.
    //
    // It recovered earlier rounds' evidence by reading artifact bodies stored
    // inside `.malaclaw/flow/checkpoints/**`. That directory is excluded from
    // materialization before declared reads are matched, so the stage threw
    // "No flow checkpoints are available" on a workspace that had them — and
    // the only ways to make it work are to hand a worker engine state or to
    // teach the engine what `evidence/source-packets.json` means. Neither is
    // acceptable: the first dissolves the isolation boundary, the second puts
    // manuscript vocabulary in the runtime.
    //
    // Nothing is lost. Certification is the durable record: it carries every
    // certified entry forward across rounds, refuses to restart from zero on
    // a malformed history, and re-verifies what it carries against the text
    // and policy in force now. `longwrite research backfill-validated-
    // evidence-history` remains available to an operator on a canonical
    // workspace for the one case this served — a history file lost outright.
    certifySourceEvidenceStage({ prefix: "quality_" }),
    finalizeEvidenceDepthStage({ prefix: "quality_" }, {
      title: "Finalize refreshed citation depth from source evidence",
      // The outline exists by the quality loop, so this is the one path where
      // a real, section-named citation plan can be produced.
      withCitationPlan: true,
    }),
    scriptStage({
      id: "quality_corpus_gates",
      title: "Re-evaluate corpus gates on refreshed citation depth",
      owner: "source-curator", inputs: ["sources/classified_sources.jsonl", "sources/search-plan.json"],
      outputs: ["reports/corpus-gates.json", "reports/corpus-gates.md"], validators: ["required_output_exists"], runtime: "script",
      command: longwriteCommand(["research", "corpus-gates", "."]),
    }),
    scriptStage({
      id: "quality_allocate_evidence",
      title: "Reallocate section evidence from refreshed corpus",
      owner: "source-curator", inputs: ["outline.json", "evidence/chunks.jsonl", "sources/classified_sources.jsonl"],
      outputs: ["evidence/coverage.json"], validators: ["required_output_exists"], runtime: "script",
      command: longwriteCommand(["evidence", "allocate", "."]),
    }),
  ] : []).map((stage) => ({ ...stage, when: "research_expansion_dispatched >= 1" }));
  const outlineReopenStages: Array<Record<string, unknown>> = policy?.outlineReviewEnabled && policy?.semanticScreenEnabled && provider !== "seed" ? [
    scriptStage({
      id: "quality_outline_survey_contract",
      title: "Audit a reopened outline against the survey contract",
      owner: "analyst", inputs: ["outline.json", "reports/action-dispatch-outline.json"],
      outputs: ["reports/survey-contract.json", "reports/survey-contract.md"], validators: ["required_output_exists"], runtime: "script",
      command: longwriteCommand(["research", "survey-contract", "."]),
    }),
    scriptStage({
      id: "quality_outline_structure_audit",
      title: "Audit a reopened outline for structural coherence",
      owner: "analyst", inputs: ["outline.json", "reports/action-dispatch-outline.json"],
      outputs: ["reports/structure-audit.json", "reports/structure-audit.md"], validators: ["required_output_exists"], runtime: "script",
      command: longwriteCommand(["review", "structure", "."]),
    }),
    scriptStage({
      id: "quality_outline_reopen_validate",
      title: "Validate an outline reopening before downstream revision",
      owner: "analyst", inputs: ["reviews/action-plan.json", "reports/survey-contract.json", "reports/structure-audit.json"],
      outputs: ["reports/outline-reopen.md"], validators: ["required_output_exists"], runtime: "script",
      command: longwriteCommand(["review", "validate-outline-reopen", ".", "--action-plan", "reviews/action-plan.json"]),
    }),
    scriptStage({
      id: "quality_reallocate_outline_evidence",
      title: "Reallocate evidence after a validated outline reopening",
      owner: "source-curator", inputs: ["outline.json", "evidence/chunks.jsonl", "sources/classified_sources.jsonl", "reports/outline-reopen.md"],
      outputs: ["evidence/coverage.json"], validators: ["required_output_exists"], runtime: "script",
      command: longwriteCommand(["evidence", "allocate", "."]),
    }),
  ] : [];
  const adaptiveChildren: Array<Record<string, unknown>> = [
    stallStatus,
    directionMemory,
    comparisonOpportunities,
    artifactPlanner,
    planner,
    splitActionPlan,
    researchDispatch,
    dispatchMetrics,
    ...evidenceRefreshStages,
    outlineDispatch,
    ...outlineReopenStages,
    revisionDispatch,
    ...children.filter((stage) => !["route", "expand_research", "revise"].includes(String(stage.id))),
  ];
  for (const stage of adaptiveChildren) {
    if (["claim_judge", "claim_score"].includes(String(stage.id))) {
      stage.when = "manuscript_revision_planned >= 1";
    }
  }
  qualityLoop.stages = adaptiveChildren;
  for (const stage of adaptiveChildren) {
    if (stage.id !== "review") continue;
    stage.optional_inputs = [...((stage.optional_inputs as string[] | undefined) ?? []), "reviews/action-plan.json", "reviews/artifact-plan.json"];
    stage.skills = [...((stage.skills as string[] | undefined) ?? []), "reviews/action-plan.json", "reviews/artifact-plan.json"];
    stage.instructions = [
      ...((stage.instructions as string[] | undefined) ?? []),
      "When reviews/action-plan.json and reviews/artifact-plan.json exist, independently check every selected action and artifact intent against its quantitative acceptance_criteria. Report each unmet criterion as an unresolved finding; do not award credit for a claimed fix without its stated observable result.",
    ];
  }
  // A final release validation has stricter, manuscript-wide checks than a
  // peer-review score alone (for example live URLs and woven A/B depth).  Do
  // not leave those findings as a dead-end after the normal quality budget:
  // write them as an advisory report, then run a configured bounded number of
  // rounds through the same trusted dispatcher and deterministic rebuild.
  // The final hard validator still decides publication eligibility.
  {
    const finalReleaseBaseline = scriptStage({
      id: "final_release_baseline",
      title: "Snapshot release metrics before one recovery round",
      owner: "analyst",
      inputs: ["reports/release-gates.json", "reports/evidence-audit.json", "reports/metrics.json"],
      outputs: ["reports/final-release-baseline.json"], validators: ["required_output_exists"], runtime: "script",
      command: longwriteCommand(["research", "final-release-baseline", "."]),
    });
    const releaseAssessment = scriptStage({
      id: "final_release_assessment",
      title: "Assess final release gates for bounded recovery",
      owner: "artifact-builder",
      inputs: ["chapters/*.md", "sources/classified_sources.jsonl", "sources/bibliography.bib", "reviews/scorecard.json"],
      outputs: ["reports/longwrite-validation.json", "reports/longwrite-validation.md", "reports/release-gates.json", "reports/metrics.json"],
      validators: ["required_output_exists"], runtime: "script",
      command: validateResearchAdvisoryCommand(),
    });
    const finalReleaseProgress = scriptStage({
      id: "final_release_progress",
      title: "Require measurable final-release recovery progress",
      owner: "analyst",
      inputs: ["reports/final-release-baseline.json", "reports/release-gates.json", "reports/evidence-audit.json", "reports/metrics.json"],
      // This command re-runs release validation, which merges its current gate
      // metrics into the shared report. Declare that stage-local effect so the
      // bounded recovery result can commit transactionally.
      owns: ["reports/metrics.json"],
      writes: ["reports/metrics.json"],
      outputs: ["reports/final-release-progress.json", "reports/final-release-progress.md", "reports/action-acceptance.json"], validators: ["required_output_exists"], runtime: "script",
      command: longwriteCommand(["research", "assess-final-release-progress", "."]),
    });
    const citationRepairPacket = scriptStage({
      id: "citation_repair_packet",
      title: "Materialize exact packet-backed citation repairs",
      owner: "source-curator",
      inputs: ["evidence/citation-ledger.jsonl", "evidence/section-*.json", "chapters/*.md"],
      outputs: ["reviews/citation-repair-packet.json", "reviews/citation-repair-packet.md"], validators: ["required_output_exists"], runtime: "script",
      command: longwriteCommand(["research", "citation-repair-packet", "."]),
    });
    const citedSourceUpgradePacket = scriptStage({
      id: "cited_source_upgrade_packet",
      title: "Materialize distinct and accepted source citation upgrades",
      owner: "source-curator",
      inputs: ["chapters/*.md", "evidence/section-*.json", "sources/classified_sources.jsonl"],
      outputs: ["reviews/cited-source-upgrade-packet.json", "reviews/cited-source-upgrade-packet.md"], validators: ["required_output_exists"], runtime: "script",
      command: longwriteCommand(["research", "cited-source-upgrade-packet", "."]),
    });
    const finalReleasePlanner = scriptStage({
      id: "final_release_plan",
      title: "Plan corrective actions for failed final release gates",
      owner: "analyst",
      // Recovery planning is an operational decision, not a fresh whole-paper
      // review.  Passing the complete historical scorecard, source inventory,
      // and prior planning trail caused retries to spend their entire unit
      // budget re-reading stale criticism.  The deterministic release report,
      // current scorecard, and finite citation-repair packet contain exactly
      // the facts needed to select the next bounded action.
      inputs: ["reports/longwrite-validation.json", "reports/release-gates.json", "reviews/scorecard.json"],
      optional_inputs: ["reports/action-acceptance.json", "reports/final-release-progress.json"],
      outputs: ["reviews/action-plan.json", "reports/final-release-plan-repair.md"],
      validators: ["required_output_exists"], runtime: "script",
      command: longwriteCommand(["research", "generate-final-release-plan", "."]),
    });
    const recoveryWhen = (stage: Record<string, unknown>): Record<string, unknown> => ({
      ...stage,
      // Some children have a stronger local safety predicate (notably visual
      // review requires fresh caption-page renders). The containing recovery
      // loop is already entered only after a failed final-release assessment.
      when: typeof stage.when === "string" ? stage.when : "final_release_gate_pass < 1",
    });
    const finalReleaseRecoveryChildren: Array<Record<string, unknown>> = [
      recoveryWhen(finalReleaseBaseline),
      recoveryWhen(finalReleasePlanner),
      recoveryWhen(splitActionPlan),
      recoveryWhen(researchDispatch),
      // dispatchMetrics is gated by the recovery predicate, but the refresh
      // stages keep their own research_expansion_dispatched gate (recoveryWhen
      // must not clobber it) so a no-op recovery round still skips them.
      ...(evidenceRefreshStages.length ? [recoveryWhen(dispatchMetrics)] : []),
      ...evidenceRefreshStages,
      recoveryWhen(outlineDispatch),
      ...outlineReopenStages.map(recoveryWhen),
      recoveryWhen(citationRepairPacket),
      recoveryWhen(citedSourceUpgradePacket),
      recoveryWhen(revisionDispatch),
      ...children
        .filter((stage) => !["route", "expand_research", "revise"].includes(String(stage.id)))
        .map(recoveryWhen),
      scriptStage({
        id: "final_release_verify_citations",
        title: "Re-verify cited URLs after final-release recovery",
        owner: "source-curator",
        inputs: ["chapters/*.md", "sources/classified_sources.jsonl"],
        outputs: ["sources/citation-verification.jsonl", "reports/source-verification.md"],
        validators: ["required_output_exists", "jsonl_parseable"], runtime: "script",
        command: longwriteCommand(["research", "verify", "."]),
      }),
      scriptStage({
        id: "final_release_assess_research",
        title: "Reassess literature and citation quality after recovery",
        owner: "analyst",
        inputs: ["sources/classified_sources.jsonl", "sources/citation_plan.jsonl", "chapters/*.md", "sources/bibliography.bib"],
        outputs: ["reports/research-assessment.json", "reports/research-assessment.md", "sources/source_upgrade_plan.jsonl"],
        validators: ["required_output_exists"], runtime: "script",
        command: assessResearchCommand(),
      }),
      // Unguarded on purpose: this is the measurement that DECIDES whether the
      // release gate passes. Guarding it on the gate's own value would make
      // the verdict depend on itself and freeze whatever the last round said.
      releaseAssessment,
      // Guarded, because it asks "did this recovery round improve anything?"
      // against reports/final-release-baseline.json — a snapshot only the
      // guarded baseline stage writes. Leaving it unguarded meant that
      // entering the improve loop with a passing release gate (but, say, a
      // failing review score) skipped the baseline and then required it,
      // failing the run on a missing input at the very end.
      recoveryWhen(finalReleaseProgress),
    ];
    const configRead = "longwrite.yaml";
    // Measurement is tiered because the tiers cost different amounts and
    // answer at different moments. Each stage declares ONLY the metrics its
    // tier owns: a stage claiming every registered metric while measuring one
    // tier reports the rest as its own responsibility and never produces them.
    // A measurement runs in an isolated workspace containing exactly what it
    // declared it reads. That is what makes an undeclared read impossible
    // rather than merely detectable — and it means an undeclared dependency is
    // not a subtle bug but an empty directory. The reads come from the metric
    // registry's own `dependencies`, so a metric that starts reading something
    // new says so in one place.
    const readsForMetrics = (metrics: string[]): string[] => [...new Set([
      configRead,
      ...metrics.flatMap((metric) => {
        const definition = metricDefinition(metricId(metric));
        return [...definition.dependencies, ...(definition.raw_output ?? [])];
      }),
    ])].sort();
    const measurementStages = (["unit", "round"] as const).map((tier) => scriptStage({
      id: `measure_${tier}_metrics`,
      title: `Measure ${tier}-tier metrics`,
      owner: "analyst",
      kind: "measurement",
      // A measurement observes; it owns nothing. An envelope here would let
      // the thing being graded edit the thing grading it.
      owns: [],
      reads: readsForMetrics(metricsOfTier(tier)
        .filter((metric) => metricDefinition(metric).measurement_kind === "script").map(String)),
      writes_observations: metricsOfTier(tier)
        .filter((metric) => metricDefinition(metric).measurement_kind === "script").map(String),
      outputs: ["reports/measurements.json"],
      validators: ["required_output_exists"],
      runtime: "script",
      command: longwriteCommand(["metrics", "evaluate", ".", "--tier", tier]),
    }));
    // One acquisition stage per model or external metric. `metrics evaluate`
    // marks non-script metrics deferred by design; their producer-specific
    // acquisition supplies the actual model judgment or toolchain value.
    const acquisitionStages = [...metricsOfTier("release"), ...metricsOfTier("round")]
      .map(String)
      .filter((metric) => metricDefinition(metricId(metric)).measurement_kind !== "script")
      .map((metric) => scriptStage({
        id: `acquire_${metric}`,
        title: `Acquire ${metric} from its declared producer`,
        owner: "analyst",
        kind: "measurement",
        // Post-repair acquisition must obtain a new producer result before
        // reducing it; otherwise it only relabels pre-repair evidence.
        refresh_producers: true,
        // Claim judgments are only as current as the ledger and audit they
        // judge against, and a repair invalidates both. Refreshing the judge
        // alone judged pre-consolidation inputs, and the round then rebuilt them
        // underneath it. The chain runs in workflow (dependency) order.
        refresh_producer_outputs: metric === "claim_support"
          ? ["evidence/citation-ledger.jsonl", "reports/evidence-audit.md", ...metricDefinition(metricId(metric)).raw_output]
          : metricDefinition(metricId(metric)).raw_output,
        owns: [],
        // The final production-effects pass adds the producer's compiled read
        // surface, after it has derived operation and merged-state reads.
        reads: readsForMetrics([metric]),
        writes_observations: [metric],
        outputs: ["reports/measurements.json"],
        validators: ["required_output_exists"],
        runtime: "script",
        command: longwriteCommand(["metrics", "acquire", ".", "--metric", metric]),
      }));

    // The adjudication branch, for the one metric that genuinely has competing
    // judgments. `review_score` reduces several personas scoring the same
    // manuscript; when they materially disagree the acquisition refuses to
    // report a number, because a reduction is not a resolution. Something has
    // to actually resolve it, and until these two stages existed the refusal
    // made the metric permanently unavailable while the budget still priced an
    // adjudication call that nothing performed.
    //
    // Two stages, because they are two different acts: measuring the spread is
    // deterministic arithmetic over the scorecard, and RESOLVING it is a
    // judgment that costs a high-tier call — which is why the second one is
    // guarded and the first one is not.
    const assessDisagreement = scriptStage({
      id: "assess_review_disagreement",
      title: "Measure how far the persona reviews disagree",
      owner: "analyst",
      // It writes into the shared guard file as well as its own report, and it
      // says so: an undeclared write is invisible to the effect checks whatever
      // else happens to permit it today.
      kind: "mutation",
      owns: ["reports/review-disagreement.json", "reports/metrics.json"],
      writes: ["reports/review-disagreement.json", "reports/metrics.json"],
      corrective_capability: "operator",
      reads: [configRead, "reviews/scorecard.json", "reports/metrics.json"],
      optional_inputs: ["reviews/scorecard.json"],
      outputs: ["reports/review-disagreement.json"],
      validators: ["required_output_exists"],
      runtime: "script",
      command: longwriteCommand(["review", "assess-disagreement", "."]),
    });
    const adjudicateReviewScore = agentStage({
      id: "adjudicate_review_score",
      title: "Resolve a material disagreement between persona reviews",
      owner: "analyst",
      // The judgment that settles a contested release score runs at the
      // highest tier the manifest declares, and at none when it declares none.
      ...(declaredTiers.has("high") ? { model_tier: "high" } : {}),
      // Only when the judges actually disagree. A guard is right here and wrong
      // for reachability: an unreachable objective needs to be REPORTED, while
      // an adjudication nobody needs is simply a call not worth making.
      when: "review_score_disagreement >= 1",
      owns: ["reviews/adjudication/**"],
      writes: ["reviews/adjudication/review_score.json"],
      reads: [configRead, "reviews/scorecard.json", "reports/review-disagreement.json",
              "chapters/**", "paper/main.tex"],
      inputs: ["reviews/scorecard.json", "reports/review-disagreement.json"],
      skills: ["reviews/scorecard.json", "reports/review-disagreement.json"],
      outputs: ["reviews/adjudication/review_score.json"],
      validators: ["required_output_exists"],
      validator_commands: [longwriteCommand(["review", "validate-adjudication", ".", "--metric", "review_score"])],
      instructions: [
        "reports/review-disagreement.json names the personas whose overall scores are furthest apart and by how much. reviews/scorecard.json carries every persona's per-dimension scores and summary.",
        "Read the manuscript passages the disagreeing personas actually cite before deciding. An adjudication that restates the spread without examining the work is not a resolution.",
        "Write ONLY reviews/adjudication/review_score.json as {version:1,by,at,status,resolved_score?,scorecard_digest,rationale}. Copy scorecard_digest verbatim from reports/review-disagreement.json: it binds your ruling to the exact scorecard you read, so a later review round cannot inherit it. `by` names you as the adjudicating role; `rationale` states which reading you found better supported and why, in the reviewers' own terms.",
        "status is exactly one of resolved or unresolved. `resolved` REQUIRES resolved_score: the score on the reviewers' own 0-10 rubric that the dispute settles at, which becomes the recorded value for this metric. Do not restate the median — if the median was already right, say so and give it as the resolved_score.",
        "resolved_score must lie between the lowest and highest persona overall in reports/review-disagreement.json. You are choosing between the readings on the table; a number outside them settles a different argument.",
        "`unresolved` is a real answer and you may not name a score with it. Use it when the disagreement cannot be settled on the evidence available; the metric then stays unavailable and an operator is told you examined it and why it could not be closed.",
        "You are resolving a disagreement about the manuscript, not changing the rubric and not lowering the target. Choosing a resolved_score outside the range the personas actually reported is not an adjudication of their dispute.",
      ],
    });

    // Runs BEFORE the improve loop, and emits a verdict rather than gating a
    // stage. A `when:` guard would make an unreachable objective look like a
    // phase that was skipped; the verdict makes it a named, actionable pause.
    const assessReachability = scriptStage({
      id: "assess_reachability",
      title: "Assess whether each declared objective is reachable at all",
      owner: "analyst",
      // NOT `kind: measurement`. A measurement unit emits an observation
      // envelope the kernel ingests from its first output; this stage emits a
      // VERDICT about whether objectives can be met at all. Declaring it a
      // measurement made the kernel try to parse the reachability report as a
      // measurement envelope and fail the stage.
      reads: [configRead, "sources/**", "outline.json", "reports/longwrite-validation.json"],
      // Optional, deliberately. Reachability REPORTS that a corpus has not
      // been evaluated; requiring the corpus as a hard input would fail the
      // stage in exactly the situation it exists to describe.
      optional_inputs: ["sources/classified_sources.jsonl", "reports/longwrite-validation.json"],
      outputs: ["reports/gate-reachability.json", "reports/gate-reachability.md", "reports/reachability-verdict.json"],
      validators: ["required_output_exists"],
      runtime: "script",
      command: longwriteCommand(["research", "assess-reachability", "."]),
    });

    // Reached when a contract outcome maps to `diagnose`. Its output is a
    // DECISION, validated against the registries: a different effect, a
    // different capability, an operator question, or a verdict that the target
    // is unreachable. It may not touch a manuscript artifact and it may not
    // lower a target — an unmet objective met by redefining it is the failure
    // this subflow exists to prevent.
    // Two units, because they are two different acts. Assembling the packet is
    // deterministic bookkeeping over the objective's history; DECIDING what to
    // try next is a judgment. One stage doing both wrote outside its declared
    // envelope and never produced the decision it promised.
    const diagnosisPacket = scriptStage({
      id: "build_diagnosis_packet",
      title: "Assemble the diagnosis packet for a stalled objective",
      owner: "analyst",
      phase: "improve",
      kind: "mutation",
      owns: ["repair/**"],
      writes: ["repair/diagnosis-packet.json"],
      // The engine's published observation snapshot, NOT the observation
      // store. `.malaclaw` is excluded from materialization before declared
      // reads are matched, so declaring the store named zero files and
      // diagnosis silently assembled an empty measured history.
      reads: [configRead, "repair/**", "reviews/**", "reports/**", ".malaclaw/flow/engine-snapshot/observations.json"],
      outputs: ["repair/diagnosis-packet.json"],
      validators: ["required_output_exists"],
      runtime: "script",
      command: longwriteCommand(["review", "diagnose-objective", "."]),
      enabled: false,
      skippable: true,
      disabled_reason: "runs with the diagnosis stage the kernel reaches through its diagnose transition",
    });
    const diagnoseObjective = agentStage({
      id: "diagnose_objective",
      title: "Diagnose an objective that repeated repair could not meet",
      owner: "analyst",
      phase: "improve",
      kind: "mutation",
      // Diagnosis is the one unit that sees a whole objective's history and
      // decides what to try next; it runs at the highest tier the manifest
      // declares, and at none when it declares none.
      ...(declaredTiers.has("high") ? { model_tier: "high" } : {}),
      owns: ["reviews/diagnosis.json"],
      writes: ["reviews/diagnosis.json"],
      reads: [configRead, "repair/diagnosis-packet.json"],
      inputs: ["repair/diagnosis-packet.json"],
      skills: ["repair/diagnosis-packet.json"],
      outputs: ["reviews/diagnosis.json"],
      // The promise that this stage produces a DECISION the kernel will act on,
      // not a report. Declaring it is what makes an unreadable or invalid
      // diagnosis an operator block instead of a resume that repeats the repair
      // the decision was supposed to replace.
      diagnosis_output: "reviews/diagnosis.json",
      validators: ["required_output_exists"],
      // The contract is enforced by a real validator rather than a schema_ref
      // pointing at a file nothing in this repository ships.
      validator_commands: [longwriteCommand(["review", "validate-diagnosis", "."])],
      instructions: [
        "Read repair/diagnosis-packet.json. It carries this objective's whole history: every strategy already attempted with its outcome, every value already measured, whether the target is reachable at all, and the packet the failed action received.",
        "Write ONLY reviews/diagnosis.json as {version:1,objective,decision,detail,next_effect?,next_capability?,operator_question?}.",
        "decision is exactly one of retry_with_different_effect (name next_effect), escalate_capability (name a registered next_capability), operator_required (state the operator_question), or target_infeasible.",
        "Choose a strategy that has NOT already been attempted; the packet lists what has. Repeating one spends a round to relearn what the journal already records.",
        "You may not lower or restate the target. An objective met by redefining it is not met. If the target cannot be reached with the evidence available, say target_infeasible and explain what would have to change.",
      ],
      // Not part of the ordinary graph. The kernel reaches this stage through
      // the dispatch stage's `on_diagnose` transition, and running it in
      // sequence would diagnose an objective nobody questioned.
      enabled: false,
      // A disabled unit must be explicitly skippable: the engine refuses to
      // let a required unit vanish from the graph without someone saying it
      // may.
      skippable: true,
      disabled_reason: "reached only through the kernel's diagnose transition, never in graph order",
    });
    const finalValidateIndex = next.stages.findIndex((stage) => stage.id === "final_validate");
    if (finalValidateIndex < 0) throw new Error("auto_research_agentic requires final_validate for final-release recovery");
    next.stages.splice(finalValidateIndex, 0,
      assessReachability,
      diagnosisPacket,
      ...measurementStages,
      // The disagreement is measured and, if it is material, resolved BEFORE
      // the acquisition that refuses an unadjudicated value.
      assessDisagreement,
      adjudicateReviewScore,
      ...acquisitionStages,
      releaseAssessment,
      diagnoseObjective,
      loopStage({
        id: "final_release_recovery_loop",
        title: "Recover failed final release gates",
        max_rounds: policy?.improvementMaxRounds ?? 3,
        stop_when: "final_release_gate_pass >= 1",
        // A bounded recovery that cannot satisfy deterministic publication
        // gates must stay visibly failed. Treating exhaustion as success lets
        // a bad manuscript proceed to packaging.
        on_exhaustion: "fail",
        stages: finalReleaseRecoveryChildren,
      }),
    );
  }
  next.tool_catalog = [
    action({
      ...expand,
      id: "targeted_research_expansion",
      title: "Expand research evidence for an identified coverage gap",
      inputs: [
        ...((expand.inputs as string[] | undefined) ?? []).filter((input) => input !== "reports/remediation-plan.json"),
        "reviews/action-plan.json",
      ],
      optional_inputs: [...new Set([
        ...((expand.optional_inputs as string[] | undefined) ?? []),
        "reviews/artifact-plan.json",
        // What the target ledger says is still missing. The ledger could
        // already name an unresolved landmark and nothing fed it back into
        // retrieval, so the same gap survived every round while each round
        // spent its budget on sources nobody had asked for.
        "research/retrieval-brief.json",
      ])],
      skills: [...new Set([
        ...((expand.skills as string[] | undefined) ?? []),
        "research/retrieval-brief.json",
      ])],
      instructions: [
        ...((expand.instructions as string[] | undefined) ?? []),
        "research/retrieval-brief.json lists the landmark targets the ledger still has no source for, with how many times each has been attempted. Search for those FIRST: a target listed there is one this paper has already decided it needs, and a round that returns other sources leaves the same coverage gap open.",
      ],
      // The adaptive adapter reads reviews/action-plan.json; the fixed v2
      // command continues to read reports/remediation-plan.json.
      command: longwriteCommand(["research", "expand", ".", "--action-plan", "reviews/action-plan.json"]),
      // Distinct objectives/scopes are separate instances even when they use
      // this capability; MalaClaw serializes overlapping envelopes.
      max_invocations: 10,
    }),
    // These were REGISTERED, routable and selectable, and neither had
    // an executable action: the plan splitter dropped them into no phase group
    // and the catalog had no entry to dispatch. A recovery loop could diagnose
    // the same bibliography defect every round with nothing ever acting on it.
    action({
      id: "repair_bibliography",
      title: "Re-derive the bibliography from the classified corpus",
      owner: "source-curator",
      inputs: ["reviews/action-plan.json", "sources/classified_sources.jsonl"],
      instructions: [
        "The bibliography and citation plan are DERIVED from sources/classified_sources.jsonl. An inconsistency between them and the corpus is repaired by re-deriving them, never by editing the derived file.",
      ],
      // The bibliography only: the citation plan allocates sources to outline
      // sections and is not this capability's to rebuild.
      outputs: ["sources/bibliography.bib", "reports/bibliography-repair.md"],
      validators: ["required_output_exists"],
      runtime: "script",
      command: longwriteCommand(["research", "repair-bibliography", "."]),
      max_invocations: 10,
    }),
    action({
      id: "repair_citation_plan",
      title: "Rebuild section citation allocations from the outline and corpus",
      owner: "source-curator",
      inputs: ["reviews/action-plan.json", "outline.json", "sources/classified_sources.jsonl", "sources/citation_plan.jsonl"],
      instructions: [
        "Regenerate only sources/citation_plan.jsonl from the current real outline sections and classified corpus. Do not alter bibliography or source metadata.",
      ],
      outputs: ["sources/citation_plan.jsonl", "reports/citation-plan-repair.md"],
      validators: ["required_output_exists", "jsonl_parseable"],
      runtime: "script",
      command: longwriteCommand(["research", "repair-citation-plan", "."]),
      max_invocations: 10,
    }),
    action({
      id: "repair_source_metadata",
      title: "Re-derive source identity and metadata from the corpus the records name",
      owner: "source-curator",
      inputs: ["reviews/action-plan.json", "sources/classified_sources.jsonl"],
      instructions: [
        "Identity is re-derived from the corpus rather than edited in place: a record whose metadata disagrees with the source it names is corrected by reading the source again.",
      ],
      outputs: ["sources/source-identities.jsonl", "reports/source-identities.md",
                "reports/source-metadata-repair.md"],
      validators: ["required_output_exists"],
      runtime: "script",
      command: longwriteCommand(["research", "repair-source-metadata", "."]),
      max_invocations: 10,
    }),
    action({
      id: "reopen_outline",
      title: "Reopen the approved outline for a structural correction",
      owner: "outline-architect",
      inputs: ["reviews/action-plan.json", "outline.md", "outline.json", "sources/classified_sources.jsonl", "evidence/source-packets.json", "evidence/active-validated-source-evidence.json", "reports/corpus-gates.md"],
      optional_inputs: ["reviews/artifact-plan.json", "sources/semantic-screening.json", "reports/evidence-depth-finalization.md", "reviews/scorecard.json"],
      skills: ["reviews/action-plan.json", "outline.json", "sources/classified_sources.jsonl", "evidence/source-packets.json", "evidence/active-validated-source-evidence.json", "reports/corpus-gates.md"],
      instructions: [
        "This action is authorized only because the validated plan selected reopen_outline. Rewrite outline.md and outline.json to repair the named major/critical structural, scope, or taxonomy defect. Use only current classified source IDs and contributions backed by the cumulative validated-evidence dossier; make the replacement organizing argument, comparison logic, limitations, and section purposes explicit. Every outline.json section MUST retain a non-empty keywords array for deterministic evidence allocation; preserve existing keywords when a section survives, and provide 2–4 focused keywords for every new section. Once chapters/*.md exist, section IDs are immutable manuscript identity keys: preserve the exact existing ID sequence and section count. You may change titles, ordering logic, and chapter purposes, but never rename, add, remove, or repurpose an ID; an ID change requires an explicit chapter-migration action, which this tool does not have.",
        "Write feedback/outline-revision.md with the exact action-plan findings addressed, the structural change, and any remaining evidence limitation. Do not draft chapters, alter figures, fabricate sources, or turn an unresolved empirical question into a result. The following scripts re-audit the outline before downstream evidence allocation.",
      ],
      outputs: ["outline.md", "outline.json", "feedback/outline-revision.md"], validators: ["required_output_exists", "non_empty_markdown"],
      requires_human_approval: policy?.outlineApprovalMode === "human",
      max_invocations: 10,
    }),
    action({
      ...revise,
      id: "revise_sections",
      title: "Revise evidence-backed prose and structure",
      inputs: [
        ...((revise.inputs as string[] | undefined) ?? []).filter((input) => input !== "reports/routing.md"),
        "reviews/action-plan.json",
      ],
      optional_inputs: [
        ...((revise.optional_inputs as string[] | undefined) ?? []),
        "reviews/artifact-plan.json",
        "reports/action-dispatch.json",
        "reviews/citation-repair-packet.json",
        "reviews/citation-repair-packet.md",
        "reviews/cited-source-upgrade-packet.json",
        "reviews/cited-source-upgrade-packet.md",
      ],
      instructions: [
        ...((revise.instructions as string[] | undefined) ?? []),
        "Source markers are executable evidence links, not optional editorial markup. Never delete or convert them to prose-only citations. Every non-empty chapter must retain at least one valid [source:<source-id>:<locator>] marker; when rewriting a factual passage, carry forward its resolving marker or replace it with a resolving marker from the current evidence packet. The deterministic citation-ledger validation runs immediately after this action and will request one corrective retry if any chapter loses its markers or any marker lacks a packet locator.",
        "When reviews/citation-repair-packet.json is present, it is a binding, finite worklist: repair every listed chapter/source item using only its exact marker options or remove/rewrite the unsupported claim. Do not retain a source-only marker, invent a locator, or claim the repair is complete while any listed item remains. In reviews/revision-report.md, list each repaired work-item key as chapter_path + source_id and state whether it was replaced or removed.",
        "When reviews/cited-source-upgrade-packet.json has required_distinct_additions > 0, it is a binding cited-source worklist. Add at least that many DISTINCT addition_candidates to their named chapters, writing a useful claim or evidence-boundary statement directly supported by each evidence_excerpt and preserving its exact_marker. Report every added source_id and chapter_path in reviews/revision-report.md. Bibliography padding, stacked citations without a supported textual role, and markers added only to raise a count do not satisfy the contract.",
        "When reviews/cited-source-upgrade-packet.json has required_replacements > 0, it is also a binding release-ratio worklist. Replace at least that many listed nonaccepted citations with distinct accepted replacement markers in the named chapter, or narrow/remove the old claim and write an accepted, packet-backed claim. Do not merely change classification metadata or cite a replacement whose packet cannot support the prose.",
        "Use reviews/artifact-plan.json when it selects a formalization. Decide the exact notation and wording from the cited evidence, define every symbol nearby, and omit the formula if the evidence cannot support a useful formalization. Never fabricate an equation, theorem, or experimental result.",
        "Never expose evidence-pipeline bookkeeping as reader-facing prose. In particular, do not call sources or evidence records packets, do not write 'not specified in packet', and do not fill tables with pipeline-status placeholders. Translate evidence boundaries into precise scholarly statements about what the cited work reports, does not evaluate, or leaves unresolved.",
      ],
      validator_commands: [
        ...((revise.validator_commands as Array<{ cmd: string; args: string[] }> | undefined) ?? []),
        // The seed provider is a deliberately tiny offline dry-run fixture;
        // live research workspaces use the same strict ledger command as
        // final validation. Seed's advisory release validation remains the
        // free control-plane rehearsal, not a provenance-quality claim.
        ...(provider === "seed" ? [] : [validateEvidenceLedgerCommand()]),
      ],
      retry: { max_attempts: 2 },
      max_invocations: 10,
    }),
    action({
      ...visualPlan,
      id: "revise_visual_plan",
      title: "Repair the placed visual plan from review findings",
      inputs: [
        ...((visualPlan.inputs as string[] | undefined) ?? []).filter((input) => input !== "reviews/artifact-plan.json"),
        "reviews/action-plan.json",
      ],
      optional_inputs: [
        ...((visualPlan.optional_inputs as string[] | undefined) ?? []),
        "reviews/artifact-plan.json",
        "reviews/scorecard.json",
        "reports/action-dispatch.json",
      ],
      instructions: [
        ...((visualPlan.instructions as string[] | undefined) ?? []),
        "Use reviews/action-plan.json, reviews/artifact-plan.json, and reviews/scorecard.json to repair only selected artifact findings. Preserve valid placements. Write a strict figures/placement-plan.json; do not edit manuscript prose, build outputs, or undeclared artifacts. Remove any artifact that is pipeline telemetry, a source inventory, or decorative rather than analytical. A validated metadata_plot is rendered from verified metadata only when it is essential to a stated reader-facing claim; do not invent plot values or use Nano Banana as evidence.",
        "For new survey-native artifacts, use table_specs for source-bound comparison/taxonomy/evidence matrices and timelines for source-selected milestones. The builder validates all source IDs and derives timeline years; do not insert raw TeX, chart code, coordinates, or unsupported numerical results.",
        "For every repaired diagram whose review specifies rows, columns, or direction, encode that requirement structurally as layout:{kind:'grid',columns:1|2|3} or layout:{kind:'flow',direction:'left_to_right'|'top_to_bottom'}. Do not leave required geometry only in placement.discussion. LongWrite deterministically renders grid layouts and validates the layout contract before rebuilding the PDF.",
      ],
      max_invocations: 10,
    }),
    action({
      id: "request_operator_clarification",
      title: "Request an operator decision",
      owner: "analyst",
      inputs: ["reviews/action-plan.json"],
      outputs: ["reviews/clarification-request.md"],
      instructions: ["Write the requested operator question from the validated action plan; do not resolve it or change the manuscript."],
      validators: ["required_output_exists", "non_empty_markdown"],
      runtime: "script",
      command: longwriteCommand(["review", "request-clarification", ".", "--action-plan", "reviews/action-plan.json"]),
      requires_operator_response: true,
      max_invocations: 1,
    }),
  ];
  // The static half of each capability's contract, straight from the registry
  // template: what it is, what it may touch, and what judges it. The dynamic
  // half — the acceptance criterion and the protected metrics at their scope —
  // is materialized per finding at dispatch, because the gate a repair answers
  // to is not known until a finding names it. Emitting an `acceptance` here
  // would be one criterion pretending to cover every dispatch.
  const declaredStageIds = new Set<string>();
  const collectStageIds = (stages: Array<Record<string, unknown>>): void => {
    for (const stage of stages) {
      declaredStageIds.add(String(stage.id));
      if (Array.isArray(stage.stages)) collectStageIds(stage.stages as Array<Record<string, unknown>>);
      if (Array.isArray(stage.steps)) {
        for (const step of stage.steps as Array<Record<string, unknown>>) declaredStageIds.add(String(step.id));
      }
    }
  };
  collectStageIds((next.stages as Array<Record<string, unknown>> | undefined) ?? []);
  next.tool_catalog = (next.tool_catalog as Array<Record<string, unknown>>).map((entry) => {
    const template = CAPABILITY_TEMPLATES.get(String(entry.id));
    if (!template) return entry;
    // A measurement name that resolves to no stage is worse than none: the
    // kernel reports the OBJECTIVE as unmeasurable when the defect is in the
    // manifest. Caught here, at compile time, where it is one line to fix.
    const unknown = template.evaluate_with.filter((id) => !declaredStageIds.has(id));
    if (unknown.length > 0) {
      throw new Error(
        `capability template ${template.id} declares evaluate_with ${unknown.join(", ")}, ` +
        `which this workflow does not declare as a stage`);
    }
    // A mutation runs against an isolated copy of exactly what it declared it
    // reads. The action already declares that: its inputs, its optional
    // inputs, and the skill documents it is given — plus the envelope it
    // edits, because a unit that cannot read what it must change rewrites it
    // from nothing. Leaving `reads` empty gave every dispatched action an
    // empty workspace.
    const declaredReads = [...new Set([
      ...((entry.reads as string[] | undefined) ?? []),
      ...((entry.inputs as string[] | undefined) ?? []),
      ...((entry.optional_inputs as string[] | undefined) ?? []),
      ...((entry.skills as string[] | undefined) ?? []),
      ...template.owns,
      "longwrite.yaml",
    ])].sort();
    // The ceiling the kernel enforces. Empty for a capability whose compiled
    // action runs a script, which is the honest answer and the one that makes
    // "an empty ceiling grants nothing" safe: without it the materializer, not
    // the manifest, chose what a repair was allowed to touch.
    const ceiling = toolCeilingFor(String(template.id));
    return {
      ...entry,
      kind: template.kind,
      owns: template.owns,
      reads: declaredReads,
      // Emitted for every runtime that can ENFORCE a grant, not only for the
      // ones that left it unset. Keying on `runtime === undefined` meant an
      // operator who explicitly selected codex — an agent runtime with harness
      // tools — got an empty ceiling in the manifest while the materializer
      // still requested editing tools, and the fail-closed check then rejected
      // the action outright. `script` is the one runtime with no harness tools
      // to grant, and the runtime-capability check refuses a ceiling on it.
      ...(ceiling.length > 0 && entry.runtime !== "script" ? { allowed_tools: ceiling } : {}),
      ...(template.evaluate_with.length > 0 ? { evaluate_with: template.evaluate_with } : {}),
      ...(entry.model_tier !== undefined
        ? { model_tier: entry.model_tier }
        : declaredTiers.has(template.model_tier) ? { model_tier: template.model_tier } : {}),
    };
  });
  if (hasCodebases) {
    const codebaseInputs = ["codebases/manifest.json", "evidence/codebase-context.md", "evidence/codebase-analysis.json", "evidence/codebase-comparison.json"];
    const codebaseInstruction = "Configured repositories are pinned codebase evidence, not scholarly literature. Use evidence/codebase-analysis.json as the validated architecture dossier and inspect its exact file/line locators before making a repository claim. Cite `[codebase:<id>]` or `[codebase:<id>:path#Lx-Ly]`; never claim execution results unless a verified empirical result artifact is supplied.";
    const architectureReviewInstruction = "Evaluate whether the manuscript's architecture, entrypoint, interface, data/control-flow, configuration, trust-boundary, and limitation claims agree with evidence/codebase-analysis.json and its exact locators. Treat missing or contradictory repository grounding as a measurable evidence/structure defect; do not award credit for merely mentioning the repository.";
    const extendCodebaseEvidence = (stage: Record<string, unknown>, instructions: string[] = [codebaseInstruction]): void => {
      stage.optional_inputs = [...new Set([...((stage.optional_inputs as string[] | undefined) ?? []), ...codebaseInputs])];
      stage.skills = [...new Set([...((stage.skills as string[] | undefined) ?? []), ...codebaseInputs])];
      stage.instructions = [...((stage.instructions as string[] | undefined) ?? []), ...instructions];
    };
    const findNestedStages = (id: string, stages: Array<Record<string, unknown>> = next.stages): Array<Record<string, unknown>> => {
      const found: Array<Record<string, unknown>> = [];
      for (const stage of stages) {
        if (stage.id === id) found.push(stage);
        if (Array.isArray(stage.stages)) found.push(...findNestedStages(id, stage.stages as Array<Record<string, unknown>>));
      }
      return found;
    };
    const outline = next.stages.find((stage) => stage.id === "outline");
    if (outline) {
      extendCodebaseEvidence(outline, [codebaseInstruction, ...selectedPaperProfile.promptOverlays.outline]);
    }
    const draftSections = next.stages.find((stage) => stage.id === "draft_sections");
    if (draftSections && Array.isArray(draftSections.steps)) {
      draftSections.steps = draftSections.steps.map((raw) => {
        const step = raw as Record<string, unknown>;
        if (step.id !== "draft") return step;
        return {
          ...step,
          optional_inputs: [...new Set([...((step.optional_inputs as string[] | undefined) ?? []), ...codebaseInputs])],
          skills: [...new Set([...((step.skills as string[] | undefined) ?? []), ...codebaseInputs])],
          instructions: [...((step.instructions as string[] | undefined) ?? []), codebaseInstruction, ...selectedPaperProfile.promptOverlays.draft],
        };
      });
    }
    const visualPlan = next.stages.find((stage) => stage.id === "visual_plan");
    if (visualPlan) {
      extendCodebaseEvidence(visualPlan, [codebaseInstruction, ...selectedPaperProfile.promptOverlays.visual]);
    }
    for (const id of ["outline_review", "outline_revise"]) {
      for (const stage of findNestedStages(id)) extendCodebaseEvidence(stage, [codebaseInstruction, architectureReviewInstruction]);
    }
    for (const id of ["initial_artifact_plan", "baseline_review", "artifact_plan", "action_plan", "review"]) {
      for (const stage of findNestedStages(id)) extendCodebaseEvidence(stage, [codebaseInstruction, architectureReviewInstruction]);
    }
    for (const id of ["reopen_outline", "revise_sections", "revise_visual_plan"]) {
      const stage = (next.tool_catalog as Array<Record<string, unknown>> | undefined)?.find((candidate) => candidate.id === id);
      if (stage) extendCodebaseEvidence(stage, [codebaseInstruction, architectureReviewInstruction]);
    }
  }
  if (hasExperiment) {
    const experimentInputs = ["evidence/experiment-packets.json", "experiments/verification.json"];
    const experimentInstruction = "The supplied experiment packet is the only empirical-result evidence. Tie an empirical claim to its named comparison, metric, paired seeds, confidence interval, and checksummed artifact. Do not infer results from repository code, runner logs, screenshots, or uncited prose. If the packet lacks support, state the limitation rather than inventing an outcome.";
    const extend = (stage: Record<string, unknown>): Record<string, unknown> => ({
      ...stage,
      optional_inputs: [...new Set([...((stage.optional_inputs as string[] | undefined) ?? []), ...experimentInputs])],
      skills: [...new Set([...((stage.skills as string[] | undefined) ?? []), ...experimentInputs])],
      instructions: [...((stage.instructions as string[] | undefined) ?? []), experimentInstruction],
    });
    for (const id of ["outline", "visual_plan", "baseline_review"]) {
      const stage = next.stages.find((candidate) => candidate.id === id);
      if (stage) Object.assign(stage, extend(stage));
    }
    const draftSections = next.stages.find((stage) => stage.id === "draft_sections");
    if (draftSections && Array.isArray(draftSections.steps)) {
      draftSections.steps = draftSections.steps.map((raw) => {
        const step = raw as Record<string, unknown>;
        return step.id === "draft" ? extend(step) : step;
      });
    }
    // Review/revision children live inside the quality loop. Supply the same
    // bounded packet to their LLM stages so empirical validity is judged from
    // audited evidence, not from a manifest boolean.
    const loop = next.stages.find((stage) => stage.id === "quality_loop");
    if (loop && Array.isArray(loop.stages)) {
      loop.stages = loop.stages.map((raw) => {
        const stage = raw as Record<string, unknown>;
        return stage.runtime === "script" ? stage : extend(stage);
      });
    }
  }
  if (selectedPaperProfile.surveyStructureMode === "advisory") {
    const guide = "The selected general paper policy allows question-driven organization: taxonomy, method-family sections and a five-source related-work matrix are guidance, not mandatory structure. Preserve stable section IDs, evidence allocation keywords, source identity and empirical provenance. Choose among declared research/repair capabilities within existing budgets; do not change acceptance targets or tool/effect grants. Exact excerpts establish traceability; independently judge claim support, contradictions and uncertainty.";
    const guideUnits = (units: Array<Record<string, unknown>>): Array<Record<string, unknown>> => units.map((unit) => {
      if (Array.isArray(unit.stages)) return { ...unit, stages: guideUnits(unit.stages as Array<Record<string, unknown>>) };
      if (Array.isArray(unit.steps)) return { ...unit, steps: guideUnits(unit.steps as Array<Record<string, unknown>>) };
      if (unit.runtime === "script" || unit.type === "action_dispatch") return unit;
      return { ...unit, instructions: [...((unit.instructions as string[] | undefined) ?? []), guide] };
    });
    next.stages = guideUnits(next.stages);
    if (Array.isArray(next.tool_catalog)) next.tool_catalog = guideUnits(next.tool_catalog as Array<Record<string, unknown>>);
  }
  // Seed + dry-run is an offline control-plane rehearsal. It has no
  // multimodal worker, so retain visual stages as explicitly skipped rather
  // than pretending that a text fixture inspected rendered PNG pages.
  if (provider === "seed") {
    const disableVisualReview = (stages: Array<Record<string, unknown>>): Array<Record<string, unknown>> => stages.map((stage) => {
      if (Array.isArray(stage.stages)) return { ...stage, stages: disableVisualReview(stage.stages as Array<Record<string, unknown>>) };
      if (Array.isArray(stage.steps)) return { ...stage, steps: disableVisualReview(stage.steps as Array<Record<string, unknown>>) };
      if (["render_visual_review", "visual_review"].includes(String(stage.id))) {
        return { ...stage, enabled: false, skippable: true, disabled_reason: "seed/dry-run rehearsal cannot attach rendered page images to a multimodal reviewer" };
      }
      return stage;
    });
    next.stages = disableVisualReview(next.stages);
  }
  return next;
}

/** Long-form stages that SHOULD be deterministic: assembly and extraction,
 *  never prose. Everything else runs on the LLM worker runtime — MalaClaw's
 *  script runtime is for tooling, not creative writing. */
const LONGFORM_SCRIPT_STAGES: Record<string, Set<string>> = {
  novel: new Set(["build"]),
  technical_book: new Set(["build_examples", "export"]),
};

function withLongformStages(mode: LongWriteModeDef): Record<string, unknown> {
  const workflow = structuredClone(mode.workflow) as { stages: Array<Record<string, unknown>> };
  const draftCommand = mode.id === "novel"
    ? draftNovelCommand()
    : mode.id === "technical_book"
      ? draftTechnicalBookCommand()
      : null;
  if (!draftCommand) return workflow;

  const finalValidator = mode.id === "novel" ? validateNovelCommand() : validateTechnicalBookCommand();
  const scriptStages = LONGFORM_SCRIPT_STAGES[mode.id];

  const mapStage = (stage: Record<string, unknown>): Record<string, unknown> => {
    if (String(stage.type) === "loop" && Array.isArray(stage.stages)) {
      return {
        ...stage,
        stages: stage.stages.map((child) => mapStage(child as Record<string, unknown>)),
      };
    }
    // Dispatch is engine-owned: a runtime/model tier belongs to the selected
    // catalog action, never to the non-executable dispatcher itself.
    if (String(stage.type) === "action_dispatch") return stage;
    // Foreach drafting/continuity steps are creative: LLM runtime.
    if (Array.isArray(stage.steps)) return stage;

    if (scriptStages.has(String(stage.id))) {
      // Deterministic assembly/extraction only. The full-workspace validator
      // does NOT run here: these stages execute before the quality loop, and
      // the validator requires the loop's feedback/revision artifacts.
      return { ...stage, runtime: "script", command: draftCommand };
    }
    // Loop review/revise stages get the deterministic scoring contract; the
    // reviser additionally re-runs the structural validators.
    if (String(stage.id) === "feedback_review") {
      return withScorecardContract(stage);
    }
    if (String(stage.id) === "revise") {
      const scored = withScorecardContract(stage);
      return {
        ...scored,
        validator_commands: [
          ...(scored.validator_commands as Array<Record<string, unknown>>),
          finalValidator,
        ],
      };
    }
    // Everything else (premise, bibles, outlines, reviews, edits) is
    // creative work for the LLM worker runtime.
    return stage;
  };
  workflow.stages = workflow.stages.map(mapStage);
  return workflow;
}

function isScriptOwned(unit: Record<string, unknown>): boolean {
  return unit.runtime === "script" || typeof unit.command === "object";
}

function applyRuntimeProfile(workflow: Record<string, unknown>, profile?: RuntimeProfileDef): Record<string, unknown> {
  if (!profile) return workflow;
  const next = structuredClone(workflow) as { stages: Array<Record<string, unknown>> } & Record<string, unknown>;
  const profileWorkflow = profile.workflow;
  if (profileWorkflow.runtime_policy) {
    next.runtime_policy = {
      ...((typeof next.runtime_policy === "object" && next.runtime_policy !== null ? next.runtime_policy : {}) as Record<string, unknown>),
      ...profileWorkflow.runtime_policy,
    };
  }
  if (profileWorkflow.model_tiers) {
    next.model_tiers = {
      ...((typeof next.model_tiers === "object" && next.model_tiers !== null ? next.model_tiers : {}) as Record<string, unknown>),
      ...profileWorkflow.model_tiers,
    };
  }

  const applyUnit = (unit: Record<string, unknown>, tier?: string): Record<string, unknown> => {
    if (!tier || isScriptOwned(unit)) return unit;
    return { ...unit, model_tier: tier };
  };

  const mapStage = (stage: Record<string, unknown>): Record<string, unknown> => {
    if (String(stage.type) === "loop" && Array.isArray(stage.stages)) {
      return {
        ...stage,
        stages: stage.stages.map((child) => mapStage(child as Record<string, unknown>)),
      };
    }
    const stageId = String(stage.id);
    let mapped = applyUnit(stage, profileWorkflow.stage_model_tiers[stageId]);
    if (Array.isArray(mapped.steps)) {
      mapped = {
        ...mapped,
        steps: mapped.steps.map((step) => {
          const stepRecord = step as Record<string, unknown>;
          return applyUnit(stepRecord, profileWorkflow.step_model_tiers[String(stepRecord.id)]);
        }),
      };
    }
    return mapped;
  };

  next.stages = next.stages.map(mapStage);
  if (Array.isArray(next.tool_catalog)) {
    next.tool_catalog = next.tool_catalog.map((rawAction) => {
      const action = rawAction as Record<string, unknown>;
      const sourceId = action.id === "targeted_research_expansion"
        ? "expand_research"
        : action.id === "revise_sections"
          ? "revise"
          : action.id === "revise_visual_plan"
            ? "visual_plan"
            : action.id === "request_operator_clarification"
              ? "action_plan"
          : String(action.id);
      return applyUnit(action, profileWorkflow.stage_model_tiers[sourceId]);
    });
  }
  return next;
}

function executionFields(override: CompileStageOverride): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of ["runtime", "model", "model_reasoning_effort", "model_tier", "requires_human_approval", "enabled"] as const) {
    if (override[key] !== undefined) out[key] = override[key];
  }
  if (override.enabled === false) out.disabled_reason = "disabled by execution.stage_overrides";
  return out;
}

function applyExecutionDefaults(
  workflow: Record<string, unknown>,
  defaults: CompileExecutionDefaults | undefined,
): Record<string, unknown> {
  if (!defaults?.model && !defaults?.model_reasoning_effort) return workflow;
  const runtimePolicy = typeof workflow.runtime_policy === "object" && workflow.runtime_policy !== null
    ? workflow.runtime_policy as Record<string, unknown>
    : {};
  return {
    ...workflow,
    runtime_policy: {
      ...runtimePolicy,
      // LongWrite execution defaults describe Codex workers. Pin the primary
      // only when no runtime profile has already made a deliberate choice, so
      // `maliang run --runtime codex` receives the workspace model instead of
      // falling back to ~/.codex/config.toml.
      ...(runtimePolicy.primary === undefined ? { primary: "codex" } : {}),
      ...(defaults.model ? { model: defaults.model } : {}),
      ...(defaults.model_reasoning_effort ? { model_reasoning_effort: defaults.model_reasoning_effort } : {}),
    },
  };
}

function applyResearchWorkflowProfile(workflow: Record<string, unknown>, profile: ResearchWorkflowProfile): Record<string, unknown> {
  const definition = researchWorkflowProfileDef(profile);
  const disabled = new Set(definition.disabledStages);
  const mapStage = (stage: Record<string, unknown>): Record<string, unknown> => {
    if (String(stage.type) === "loop" && Array.isArray(stage.stages)) {
      return {
        ...stage,
        ...(String(stage.id) === "quality_loop" ? { max_rounds: definition.maxReviewRounds } : {}),
        stages: stage.stages.map((child) => mapStage(child as Record<string, unknown>)),
      };
    }
    const id = String(stage.id);
    if (!disabled.has(id)) return stage;
    return { ...stage, skippable: true, enabled: false, disabled_reason: `${profile} workflow profile` };
  };
  return { ...workflow, stages: (workflow.stages as Array<Record<string, unknown>>).map(mapStage) };
}

/** Apply persistent user overrides after the mode transforms and runtime
 * profile. This is deliberately structural: IDs must name real generated
 * units, and script/loop/foreach constraints are rejected before a manifest
 * reaches MalaClaw. */
function applyStageOverrides(
  workflow: Record<string, unknown>,
  overrides: Record<string, CompileStageOverride> | undefined,
): Record<string, unknown> {
  if (!overrides || Object.keys(overrides).length === 0) return workflow;
  const pending = new Set(Object.keys(overrides));

  const applyStandard = (stage: Record<string, unknown>, key: string): Record<string, unknown> => {
    const override = overrides[key];
    if (!override) return stage;
    pending.delete(key);
    // A generated workflow can evolve an operational decision from a model
    // unit into a deterministic script (for example final-release routing).
    // Old workspace configs should remain runnable: retain any enabled/approval
    // setting but discard obsolete model fields rather than making `sync`
    // impossible. New scaffolds never emit these fields for script stages.
    const compatibleOverride = isScriptOwned(stage)
      ? { ...override, runtime: undefined, model: undefined, model_reasoning_effort: undefined, model_tier: undefined }
      : override;
    if (override.max_parallel !== undefined) {
      throw new Error(`execution.stage_overrides.${key}: max_parallel is only valid on a foreach stage`);
    }
    return { ...stage, ...executionFields(compatibleOverride) };
  };

  const mapStage = (stage: Record<string, unknown>, parent?: string): Record<string, unknown> => {
    const id = String(stage.id);
    const key = parent ? `${parent}.${id}` : id;
    if (String(stage.type) === "loop" && Array.isArray(stage.stages)) {
      if (overrides[key]) {
        throw new Error(`execution.stage_overrides.${key}: loop groups are not executable; override their child stages`);
      }
      return { ...stage, stages: stage.stages.map((child) => mapStage(child as Record<string, unknown>, key)) };
    }
    if (Array.isArray(stage.steps)) {
      const groupOverride = overrides[key];
      if (groupOverride) {
        pending.delete(key);
        if (groupOverride.runtime || groupOverride.model || groupOverride.model_reasoning_effort || groupOverride.model_tier || groupOverride.requires_human_approval !== undefined) {
          throw new Error(`execution.stage_overrides.${key}: foreach execution settings belong to inner steps`);
        }
        stage = { ...stage, ...(groupOverride.max_parallel !== undefined ? { max_parallel: groupOverride.max_parallel } : {}) };
      }
      return {
        ...stage,
        steps: (stage.steps as Array<Record<string, unknown>>)
          .map((rawStep) => applyStandard(rawStep, `${key}.${String(rawStep.id)}`)),
      };
    }
    return applyStandard(stage, key);
  };

  const next = structuredClone(workflow) as { stages: Array<Record<string, unknown>> } & Record<string, unknown>;
  next.stages = next.stages.map((stage) => mapStage(stage));
  if (pending.size > 0) throw new Error(`Unknown execution.stage_overrides: ${[...pending].sort().join(", ")}`);
  return next;
}

/**
 * Widen a hand-authored envelope by its own normalization backups.
 *
 * Owning a path is an allowance, not an obligation: a stage whose validator
 * never normalizes simply never writes one. Declaring it costs nothing and
 * removes a whole class of "the repair worked and the commit threw it away".
 */
function withNormalizationBackups(stage: Record<string, unknown>): Record<string, unknown> {
  const owns = Array.isArray(stage.owns) ? stage.owns.filter((v): v is string => typeof v === "string") : [];
  const backups = normalizationBackupPaths(stage, owns);
  if (backups.length === 0) return stage;
  const writes = Array.isArray(stage.writes) ? stage.writes.filter((v): v is string => typeof v === "string") : [];
  return {
    ...stage,
    owns: [...new Set([...owns, ...backups])].sort(),
    ...(writes.length > 0 ? { writes: [...new Set([...writes, ...backups])].sort() } : {}),
  };
}

/**
 * Backup paths a stage's repair validator may write beside its outputs.
 *
 * Only for units that actually run a validator command — a stage with no
 * repair pass never normalizes anything, and widening its envelope for a
 * file it cannot produce would weaken the isolation check for no reason.
 */
function normalizationBackupPaths(stage: Record<string, unknown>, outputs: string[]): string[] {
  const validators = stage.validator_commands;
  if (!Array.isArray(validators) || validators.length === 0) return [];
  return outputs
    .filter((output) => !output.includes("*") && !output.includes("{{"))
    .filter((output) => /\.(json|jsonl|md)$/.test(output))
    .flatMap((output) => [`${output}.pre-normalization.md`, `${output}.pre-normalization.json`]);
}

/** Complete the declared-effects migration at the only authoritative boundary:
 * the compiler that emits the executable MalaClaw IR.  Mode files describe
 * stage intent and outputs; this pass makes that intent an isolation envelope
 * for every ordinary unit, including loop and foreach children.  Stages that
 * already declare a narrower audited envelope retain it verbatim.
 *
 * `fulltext` is deliberately wider than its manifest output: ingestion writes
 * an indexed manifest *and* one retrieved document per source, so declaring
 * only the manifest would let the directory escape transactional isolation. */
function declareProductionEffects(workflow: Record<string, unknown>): Record<string, unknown> {
  const envelope = (stage: Record<string, unknown>, catalogAction = false): Record<string, unknown> => {
    if (String(stage.type) === "loop" && Array.isArray(stage.stages)) {
      return { ...stage, stages: stage.stages.map((child) => envelope(child as Record<string, unknown>)) };
    }
    if (Array.isArray(stage.steps)) {
      return { ...stage, steps: stage.steps.map((step) => envelope(step as Record<string, unknown>)) };
    }
    // Dispatch is kernel-owned orchestration, not a workspace mutation.
    if (String(stage.type) === "action_dispatch") return stage;
    // A stage with a hand-authored envelope keeps it — that narrowness is
    // audited — but it still needs room for a backup its own repair
    // validator may write beside an artifact it already owns. Derived from
    // that envelope, so this cannot reach a path the stage did not have.
    if (stage.kind !== undefined && !catalogAction) {
      // A hand-authored envelope is a deliberately narrow description of the
      // stage's main work, but it is not a waiver for a validator command's
      // real effects.  In particular, model stages often have their durable
      // metrics reduced by a deterministic validator.  Preserve every
      // hand-authored path and add only the operation contracts actually
      // invoked by this stage, so isolation remains bounded while a valid
      // validator cannot be rejected after doing its work.
      const contract = stageOperationContract(stage);
      const outputs = declaredOutputPaths(stage);
      const owns = [...new Set([
        ...((stage.owns as string[] | undefined) ?? []),
        ...((stage.writes as string[] | undefined) ?? []),
        ...(contract.owns ?? []),
        ...normalizationBackupPaths(stage, outputs),
      ])].sort();
      const reads = [...new Set([
        ...((stage.reads as string[] | undefined) ?? []),
        ...((stage.inputs as string[] | undefined) ?? []),
        ...((stage.optional_inputs as string[] | undefined) ?? []),
        ...(contract.reads ?? []),
        ...mergedStateReads(owns),
      ])].sort();
      return {
        ...stage,
        owns,
        writes: owns,
        ...(reads.length > 0 ? { reads } : {}),
      };
    }
    // An output may be a bare path or `{ path, schema_ref }`. Both are real
    // writes, so both must enter the isolation envelope: filtering the object
    // form out would leave a schema-contracted artifact undeclared, and the
    // engine would reject producing it as an undeclared_write.
    const outputs = declaredOutputPaths(stage);
    if (outputs.length === 0) return stage;
    const id = String(stage.id);
    // The build report is a declared OUTPUT, not merely an owned side effect.
    // The kernel issues a producer receipt per declared output, so a report
    // that is owned and not declared has no receipt — and the acquisition that
    // reduces it into `latex_build_status` had nothing to verify its
    // provenance against. It could therefore reduce a report left behind by an
    // earlier build.
    const buildReports = ["build", "initial_build", "rebuild"].includes(id)
      ? ["reports/latex-build.md", "reports/figures-build.md"] : [];
    if (buildReports.length > 0) {
      stage = { ...stage, outputs: [...new Set([...outputs, ...buildReports])] };
      outputs.push(...buildReports.filter((report) => !outputs.includes(report)));
    }
    // What the COMMANDS this stage runs actually touch.
    //
    // Derived from the operation, not the stage id. The same command is
    // scheduled under an initial id, a corpus-recovery id, a quality-refresh
    // id and a final-release id; substring rules over those names gave each
    // variant a different envelope, and silently gave none at all to a
    // variant whose name did not contain the expected fragment.
    const contract = stageOperationContract(stage);
    const owns = [...new Set([
      ...outputs,
      // Catalog actions already carry a capability template envelope before
      // this compiler pass.  Preserve it: replacing it with only concrete
      // outputs narrows a valid action such as a whole-chapter repair to a
      // glob and makes MalaClaw reject the materializer's concrete directory
      // claim.  The operation contract remains additive, never a substitute
      // for the capability ceiling.
      ...((stage.owns as string[] | undefined) ?? []),
      ...((stage.writes as string[] | undefined) ?? []),
      ...(contract.owns ?? []),
      ...(id === "final_release_plan"
        ? ["reviews/action-plan.json.pre-final-release-enrichment.json"] : []),
      ...(id === "citation_repair_packet" ? ["evidence/citation-ledger.jsonl"] : []),
      // A repair validator that unwraps a fenced envelope keeps the bytes it
      // replaced, as `<artifact>.pre-normalization.{md,json}` beside the
      // artifact. That backup is a real write, and an undeclared one fails
      // the whole commit — so a normalization that SUCCEEDED was rejected as
      // `undeclared_write` and the stage lost its repaired output.
      //
      // Derived from the unit's own outputs rather than listed per stage:
      // seven commands write these backups and exactly one stage had been
      // patched to allow it. Owning a path that is never written costs
      // nothing; not owning one that is costs the attempt.
      ...normalizationBackupPaths(stage, outputs),
    ])].sort();
    const reads = [...new Set([
      // Every LongWrite command resolves the durable project contract from
      // this file; omitting it made isolated task workspaces look complete
      // until the first validator tried to load configuration.
      "longwrite.yaml",
      // The same mistake, one level up: the engine validates a declared
      // `schema_ref` from INSIDE the isolated workspace, so a schema present
      // only in the canonical workspace fails to load and the contract is
      // reported broken instead of checked. Derived from the unit's own
      // outputs so this holds for every schema-contracted stage, not just
      // the ones someone remembered to annotate.
      ...declaredOutputSchemaRefs(stage),
      // The operation's own transitive reads — the catalog a consolidation
      // resolves markers through, the full-text bodies an index chunks, the
      // artifact families the release validator inspects. Stated once per
      // command so every variant of it is staged the same way.
      ...(contract.reads ?? []),
      // A read-modify-write artifact must be READ as well as owned. `owns`
      // permits a write; it does not copy the previous file into the task
      // workspace, so a command that MERGES into a shared artifact saw an
      // empty one and replaced values other stages had put there. Applied to
      // everything the unit owns, including its own declared outputs: a stage
      // that names `reports/metrics.json` as an output merges into it exactly
      // like one that acquires it through an operation contract.
      ...mergedStateReads(owns),
      ...(id === "citation_repair_packet" ? ["sources/classified_sources.jsonl"] : []),
      ...((stage.reads as string[] | undefined) ?? []),
      ...((stage.inputs as string[] | undefined) ?? []),
      ...((stage.optional_inputs as string[] | undefined) ?? []),
    ])].sort();
    return { ...stage, kind: "mutation", owns, writes: owns,
      // Rendering records whether there are any caption-bearing pages. A
      // multimodal review with none cannot produce a truthful page-by-page
      // verdict, so it is explicitly skipped rather than failing on invented
      // image input.
      ...(id === "visual_review" ? { when: "visual_reviewable_pages >= 1" } : {}),
      ...(reads.length > 0 ? { reads } : {}) };
  };
  const stages = Array.isArray(workflow.stages)
    ? workflow.stages.map((stage) => envelope(stage as Record<string, unknown>)) : [];
  // Catalog actions execute in the same isolated task workspace as ordinary
  // stages once a dispatcher selects them.  Leaving them outside this pass
  // meant `research expand` carried its complete operation envelope on every
  // fixed stage but not on the recovery action, which then failed only after
  // a real release finding selected it.
  const tool_catalog = Array.isArray(workflow.tool_catalog)
    ? workflow.tool_catalog.map((action) => envelope(action as Record<string, unknown>, true)) : undefined;
  /**
   * A model-metric acquisition verifies a kernel receipt whose input digest
   * covers the producer's final compiled read envelope. The receipt is
   * evidence, not authority: it must never widen a task dynamically. Bind the
   * acquisition to the producer's already-compiled reads here instead.
   *
   * This happens after envelope derivation because operation-owned outputs
   * such as reports/latex-build.md and merged state such as score history are
   * not fully known while source stages are composed. A new producer read is
   * therefore a manifest diff and contract-audit input, never a runtime
   * provenance false negative.
   */
  const flatten = (items: readonly Record<string, unknown>[]): Record<string, unknown>[] =>
    items.flatMap((stage) => [stage, ...(
      Array.isArray(stage.stages) ? flatten(stage.stages as Record<string, unknown>[]) : [])]);
  const allStages = flatten(stages);
  const bindProducerReads = (stage: Record<string, unknown>): Record<string, unknown> => {
    if (Array.isArray(stage.stages)) {
      return { ...stage, stages: stage.stages.map((child) => bindProducerReads(child as Record<string, unknown>)) };
    }
    const metric = Array.isArray(stage.writes_observations) && stage.writes_observations.length === 1
      ? String(stage.writes_observations[0]) : undefined;
    if (!metric || stage.id !== `acquire_${metric}` || metricDefinition(metricId(metric)).measurement_kind === "script") return stage;
    const rawOutputs = new Set(metricDefinition(metricId(metric)).raw_output ?? []);
    const producers = allStages.filter((candidate) => candidate !== stage
      && declaredOutputPaths(candidate).some((output) => rawOutputs.has(output)));
    if (producers.length === 0) {
      throw new Error(`model metric ${metric} has no compiled producer for ${[...rawOutputs].join(", ")}`);
    }
    return { ...stage, reads: [...new Set([
      ...((stage.reads as string[] | undefined) ?? []),
      ...producers.flatMap((producer) => (producer.reads as string[] | undefined) ?? []),
    ])].sort() };
  };
  return {
    ...workflow,
    stages: stages.map((stage) => bindProducerReads(stage)),
    ...(tool_catalog ? { tool_catalog } : {}),
  };
}

/** Every owner the compiled workflow names, so the project can attach them.
 *
 * An owner absent from `attached_agents` is a semantic-validation error the
 * shape check cannot see: the manifest parses, and the engine refuses it at
 * startup. Compilation ADDS stages the mode file never listed, so the roster
 * has to be checked against what was actually emitted rather than against what
 * the mode declared. */
export function declaredOwners(workflow: Record<string, unknown>): string[] {
  const owners = new Set<string>();
  const walk = (stages: Array<Record<string, unknown>>): void => {
    for (const stage of stages) {
      if (typeof stage.owner === "string") owners.add(stage.owner);
      if (Array.isArray(stage.stages)) walk(stage.stages as Array<Record<string, unknown>>);
      if (Array.isArray(stage.steps)) walk(stage.steps as Array<Record<string, unknown>>);
    }
  };
  walk(((workflow.stages as Array<Record<string, unknown>> | undefined) ?? []));
  for (const action of ((workflow.tool_catalog as Array<Record<string, unknown>> | undefined) ?? [])) {
    if (typeof action.owner === "string") owners.add(action.owner);
  }
  return [...owners].sort();
}

/** Compile a writing mode into a MalaClaw manifest object.
 *  The workflow block passes through verbatim, plus mode/artifact metadata.
 *  MalaClaw validates workflow correctness. */
export function compileModeToManifest(
  mode: LongWriteModeDef,
  opts: CompileOptions,
): Record<string, unknown> {
  const baseWorkflow = isResearchMode(mode)
    ? buildResearchCoreWorkflow(mode, opts.topic, opts.researchProvider ?? "seed", opts.researchPolicy)
    : buildLongformWorkflow(mode);
  const profiledWorkflow = isResearchMode(mode)
    ? applyResearchWorkflowProfile(baseWorkflow, opts.researchPolicy?.workflowProfile ?? mode.default_workflow_profile ?? "standard")
    : baseWorkflow;
  const adaptiveWorkflow = isResearchMode(mode)
    ? withAgenticResearchStages(profiledWorkflow, opts.researchPolicy, opts.researchProvider ?? "seed")
    : profiledWorkflow;
  const productionWorkflow = isResearchMode(mode)
    ? withProductionAutoResearchV2(
        adaptiveWorkflow as { stages: Array<Record<string, unknown>> } & Record<string, unknown>,
        { offlineRehearsal: (opts.researchProvider ?? "seed") === "seed" },
      )
    : adaptiveWorkflow;
  const workflow = declareProductionEffects(withFulltextCheckpoints(applyExecutionDefaults(
    applyStageOverrides(applyRuntimeProfile(productionWorkflow, opts.runtimeProfile), opts.stageOverrides),
    opts.executionDefaults,
  )));
  return {
    version: 1,
    project: {
      id: opts.projectId,
      name: opts.projectName ?? opts.projectId,
      description: opts.topic ? `${mode.name} project: ${opts.topic}` : mode.description,
      attached_agents: mode.default_agents,
      ...((): Record<string, never> => {
        // Fails at COMPILE time, where the stage that names the owner is in
        // hand, rather than at run time as "owner X is not an agent" with no
        // hint of which pass introduced it. Compilation adds stages the mode
        // file never listed, so the roster must be checked against what was
        // actually emitted.
        const attached = new Set(mode.default_agents);
        const missing = declaredOwners(workflow as unknown as Record<string, unknown>)
          .filter((owner) => !attached.has(owner));
        if (missing.length > 0) {
          throw new Error(
            `compiled workflow names owner(s) ${missing.join(", ")} that ${mode.id} does not ` +
            `attach; add them to default_agents so the manifest passes semantic validation`);
        }
        return {};
      })(),
    },
    workflow: {
      mode: mode.id,
      artifact_type: mode.artifact_type,
      // All generated production stages declare their read/write envelopes.
      // Treat an omission as a compiler error: transactional isolation cannot
      // be a production guarantee while an undeclared stage can write around
      // its task workspace.
      require_declared_effects: true,
      // The kernel refuses a verification criterion whose id it was never told
      // about, and it is right to: a criterion nobody can answer can never be
      // satisfied. The registry of verifiers this product implements is the
      // only honest source for that list, so it is emitted rather than
      // maintained by hand alongside it.
      verifiers: verifierIds(),
      // Declaring the ids without declaring what ANSWERS them leaves every
      // verification criterion pending forever, and a repair that worked is
      // reported as measurement_failed.
      verifier_command: longwriteCommand(["research", "answer-verifications", "."]),
      // And how each dispatched attempt was JUDGED. The attempt ledger is
      // written at materialization, when nobody yet knows whether the repair
      // worked; without this channel every row reads `dispatched` forever and
      // diagnosis is asked to pick a different strategy from a history in which
      // nothing has failed.
      outcome_command: longwriteCommand(["research", "record-outcome", "."]),
      ...(opts.runLimits ? { run_limits: opts.runLimits } : {}),
      ...workflow,
    },
  };
}

export function manifestToYaml(manifest: Record<string, unknown>): string {
  return stringifyYaml(manifest);
}
