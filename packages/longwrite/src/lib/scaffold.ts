import fs from "node:fs/promises";
import { writeEvidenceSchemas } from "./research/evidence-schemas.js";
import { briefFromScaffoldOptions } from "./brief/from-init.js";
import { writeBrief } from "./brief/sync.js";
import { GENERATED_FILES, writeGenerated } from "./brief/ownership.js";
import { declaredOutputPaths } from "../workflow/base.js";
import type { EvidenceDomainId } from "./research/evidence-domains.js";
import path from "node:path";
import { stringify as stringifyYaml, parse as parseAgentYaml } from "yaml";
import type { LongWriteModeDef } from "./mode-schema.js";
import { compileModeToManifest, manifestToYaml } from "./compiler.js";
import { roleProfilesDir } from "./paths.js";
import type { ResearchProviderId } from "./research/providers.js";
import { dimensionsForArtifact } from "./writing/scorecard.js";
import { writeNovelStage } from "./writing/novel.js";
import { writeTechnicalBookStage } from "./writing/technical-book.js";
import { requireSupportedNode } from "./node-runtime.js";
import { loadRuntimeProfileIfSelected } from "./runtime-profiles.js";
import { researchWorkflowProfile, type ResearchWorkflowProfile } from "./research/workflow-profiles.js";
import { ensureWorkspaceEnvFiles } from "./workspace-env.js";
import { paperProfile, type PaperProfileId } from "./paper-profiles.js";
import { DEFAULT_GITHUB_CODEBASE_DISCOVERY, type CodebaseConfig, type GithubCodebaseDiscoveryConfig } from "./research/codebase-contract.js";

/**
 * The flagship workflow uses a lower-cost default for execution work and a
 * stronger model only where planning or review quality controls the next
 * branch of work. Keep this in the scaffold, rather than a mutable user-level
 * Codex config, so every new flagship run is reproducible.
 */
const HIGH = { model: "gpt-5.6-terra", model_reasoning_effort: "high" } as const;

/**
 * Stage overrides that only exist when outline review is compiled in.
 *
 * `applyStageOverrides` refuses an override naming a stage the workflow does
 * not contain — a good check, because the usual cause is a typo. But outline
 * review is skipped for a `seed` rehearsal provider, so a flagship
 * configuration pinned against a seed workspace named four stages that could
 * never exist and `sync` failed on the project's own generated config.
 *
 * It went unnoticed because `scaffold` compiles with no overrides at all and
 * the brief used to rewrite `seed` to `multi`, which quietly made the stages
 * appear. Both of those masks are gone, so the set is now conditioned on the
 * same predicate the workflow uses.
 */
const OUTLINE_REVIEW_STAGE_OVERRIDES = {
  outline_initial_review: HIGH,
  "outline_quality_loop.outline_revise": HIGH,
  "outline_quality_loop.outline_recheck_review": HIGH,
  initial_artifact_plan: HIGH,
} as const;

function flagshipExecutionConfig(outlineReviewCompiled: boolean): Record<string, unknown> {
  return {
    default_model: "gpt-5.6-luna",
    default_model_reasoning_effort: "medium",
    stage_overrides: {
      search_planner: HIGH,
      outline: HIGH,
      ...(outlineReviewCompiled ? OUTLINE_REVIEW_STAGE_OVERRIDES : {}),
      visual_plan: HIGH,
      visual_review: HIGH,
      baseline_review: HIGH,
      "improve.claim_judge": HIGH,
      "improve.visual_review": HIGH,
      "improve.review": HIGH,
    },
  };
}

export type ScaffoldOptions = {
  mode: LongWriteModeDef;
  targetDir: string;
  projectId: string;
  projectName?: string;
  authors?: Array<{ name: string; email?: string }>;
  topic?: string;
  researchProvider?: ResearchProviderId;
  researchWorkflowProfile?: ResearchWorkflowProfile;
  researchPaperKind?: "survey" | "empirical";
  researchPaperProfile?: PaperProfileId;
  codebases?: CodebaseConfig[];
  codebaseDiscovery?: GithubCodebaseDiscoveryConfig;
  researchTargetCandidates?: number;
  researchQueryBudget?: number;
  /**
   * Research policy the caller resolved itself.
   *
   * Each defaults to the paper profile when omitted. They exist because the
   * paper brief resolves them from an effort preset and an explicit budget,
   * and without somewhere to put them `buildProjectConfigDocument` silently
   * kept the profile default — so a brief asking for human outline approval,
   * eight full-text sources and one improvement round compiled to automatic
   * approval, fifty-six sources and three rounds while the preview cheerfully
   * described what had been asked for.
   */
  fulltextMaxSources?: number;
  maxEvidenceSources?: number;
  maxScreeningCandidates?: number;
  verificationMaxSources?: number;
  improvementMaxRounds?: number;
  outlineReviewMaxRounds?: number;
  outlineApprovalMode?: "auto" | "human";
  evidenceDomain?: EvidenceDomainId;
  researchWritingStrategy?: "scaffold_then_revise" | "llm_sections";
  taxonomy?: string[];
  reviewCadence?: "manual" | "daily" | "interval";
  reviewTime?: string;
  reviewIntervalHours?: number;
  batchApprovals?: boolean;
  targetLengthWords?: number;
  genre?: string;
  audience?: string;
  styleInstructions?: string;
  referenceInstructions?: string;
  /** Output language (e.g. "en", "zh", "中文"). Auto-detected from a CJK
   *  topic when omitted. */
  language?: string;
  referenceLinks?: string[];
  referenceFiles?: string[];
  outputFormats?: Array<"markdown" | "pdf">;
  publication?: {
    target?: "arxiv" | "custom";
    anonymous?: boolean;
    /** A ceiling: the manuscript must not exceed this. */
    pageLimit?: number;
    /** A floor: the manuscript must reach this. Distinct from pageLimit —
     *  conflating them turned "at least ten pages" into "at most ten". */
    minPages?: number;
    requiredSections?: string[];
    templateDir?: string;
    documentClass?: string;
    documentClassOptions?: string[];
    citationStyle?: "numeric" | "author_year";
  };
  runtimeProfile?: string;
  runLimits?: {
    max_recorded_tokens?: number;
    max_unit_minutes?: number;
    max_active_run_minutes?: number;
    on_limit?: "pause";
  };
};

/** Workers write in the topic's language unless told otherwise. */
export function detectLanguage(topic?: string, explicit?: string): string | undefined {
  if (explicit?.trim()) return explicit.trim();
  if (topic && /[぀-ヿ㐀-鿿가-힯]/.test(topic)) {
    return /[가-힯]/.test(topic) ? "ko" : /[぀-ヿ]/.test(topic) ? "ja" : "zh";
  }
  return undefined;
}

const WORKSPACE_DIRS = [
  "sources",
  "notes",
  "bibles",
  "outline",
  "chapters",
  "examples",
  "reviews",
  "reports",
  "build",
  "references",
  // Published artifact contracts. The compiled manifest declares schema_ref
  // paths into here, and MalaClaw preflights every one of them.
  "schemas",
];

type ParsedAgentTemplate = {
  id: string;
  name?: string;
  persona?: string;
  tone?: string;
  boundaries: string[];
};

function parseAgentTemplate(raw: string): ParsedAgentTemplate | null {
  try {
    const parsed = parseAgentYaml(raw) as {
      id?: string;
      name?: string;
      soul?: { persona?: string; tone?: string; boundaries?: string[] };
    };
    if (!parsed?.id) return null;
    return {
      id: parsed.id,
      name: parsed.name,
      persona: parsed.soul?.persona,
      tone: parsed.soul?.tone,
      boundaries: Array.isArray(parsed.soul?.boundaries) ? parsed.soul.boundaries : [],
    };
  } catch {
    return null;
  }
}

/** Create a self-contained writing workspace. */
/**
 * Build the component configuration document for a workspace.
 *
 * Extracted from `scaffoldWorkspace` so there is exactly ONE definition of
 * what a project's configuration is. The paper brief compiles to
 * `ScaffoldOptions` and comes through here too; a second builder taking a
 * brief straight to YAML would have quietly dropped the paper profile's
 * release gates, corpus gates and figure gates, and nothing would have said
 * so until a gate that should have applied did not.
 */
export async function buildProjectConfigDocument(opts: ScaffoldOptions): Promise<Record<string, unknown>> {
  const { mode } = opts;
  const isResearchMode = mode.artifact_type === "research_paper";
  const selectedPaperProfile = paperProfile(opts.researchPaperProfile);
  const workflowProfile = opts.researchWorkflowProfile
    ? researchWorkflowProfile(opts.researchWorkflowProfile)
    : (isResearchMode ? selectedPaperProfile.defaultWorkflowProfile : mode.default_workflow_profile ?? "standard");
  const researchProvider = opts.researchProvider ?? (isResearchMode || mode.default_workflow_profile === "deep" ? "multi" : "seed");
  const writingStrategy = opts.researchWritingStrategy ?? (isResearchMode ? "llm_sections" : "scaffold_then_revise");
  const defaultResearchCandidates = isResearchMode ? selectedPaperProfile.researchBudget.targetCandidates : 100;
  const defaultResearchQueryBudget = isResearchMode ? selectedPaperProfile.researchBudget.queryBudget : 24;
  const requireLiveUrls = isResearchMode;
  const runtimeProfile = await loadRuntimeProfileIfSelected(opts.runtimeProfile);
  const language = mode.artifact_type === "novel"
    ? detectLanguage(opts.topic, opts.language)
    : opts.language?.trim() || undefined;
  const targetLengthWords = opts.targetLengthWords
    ?? (mode.id === "auto_research_agentic" ? selectedPaperProfile.targetWords : undefined);
  return {
    version: 1,
    project: {
      id: opts.projectId,
      name: opts.projectName ?? opts.projectId,
      artifact_type: mode.artifact_type,
      mode: mode.id,
      authors: opts.authors ?? [],
    },
    ...(runtimeProfile ? { runtime_profile: runtimeProfile.id } : {}),
    research: {
      provider: researchProvider,
      paper_kind: opts.researchPaperKind ?? "survey",
      paper_profile: opts.researchPaperProfile ?? "flagship_long_paper",
      workflow_profile: workflowProfile,
      ...(opts.topic ? { topic: opts.topic } : {}),
      target_candidates: opts.researchTargetCandidates ?? defaultResearchCandidates,
      query_budget: opts.researchQueryBudget ?? defaultResearchQueryBudget,
      taxonomy: opts.taxonomy ?? [],
      codebases: opts.codebases ?? [],
      codebase_discovery: opts.codebaseDiscovery ?? DEFAULT_GITHUB_CODEBASE_DISCOVERY,
      source_policy: { ...(selectedPaperProfile.sourcePolicy ?? { min_recent_ratio: 0.4, min_verified_ratio: 0.8, max_arxiv_only_ratio: 0.6 }), require_live_urls: requireLiveUrls },
      release_gates: mode.id === "auto_research_agentic"
        ? selectedPaperProfile.releaseGates
        : { min_cited_sources: 0, min_citations_per_page: 0, min_cited_within_one_year_ratio: 0, min_accepted_cited_ratio: 0, max_cited_arxiv_only_ratio: 1, min_citation_depths_per_section: { A: 0, B: 0, C: 0 }, min_cited_ab_sources_per_taxonomy_cell: 0 },
      experiment: opts.researchPaperKind === "empirical"
        ? { enabled: true, results_path: "experiments/results.json", min_trials: 3 }
        : { enabled: false, results_path: "experiments/results.json", min_trials: 3 },
      ...(opts.evidenceDomain ? { evidence_domain: opts.evidenceDomain } : {}),
      fulltext: {
        max_core_sources: opts.fulltextMaxSources
          ?? (isResearchMode ? selectedPaperProfile.researchBudget.fulltextMaxSources : 40),
        allow_pdf_download: true,
      },
      // Scaled by paper profile rather than fixed: this cap is the ceiling on
      // how deep a manuscript's evidence can go, so it has to track the length
      // the profile is aiming for.
      semantic_screen: mode.id === "auto_research_agentic"
        ? {
          enabled: true,
          max_candidates: opts.maxScreeningCandidates ?? selectedPaperProfile.evidenceBudget.maxCandidates,
          min_candidates_per_taxonomy_cell: 3,
          max_evidence_sources: opts.maxEvidenceSources ?? selectedPaperProfile.evidenceBudget.maxEvidenceSources,
          min_supported_claims_for_a: 2, min_supported_claims_for_b: 1,
        }
        : { enabled: false, max_candidates: 80, min_candidates_per_taxonomy_cell: 3, max_evidence_sources: 24, min_supported_claims_for_a: 2, min_supported_claims_for_b: 1 },
      expansion: { max_queries_per_run: 6, target_candidates: 120, provider_timeout_seconds: 20 },
      quality_control: mode.id === "auto_research_agentic"
        ? { ...selectedPaperProfile.qualityControl, ...(opts.improvementMaxRounds !== undefined ? { max_improvement_rounds: opts.improvementMaxRounds } : {}) }
        : { max_improvement_rounds: opts.improvementMaxRounds ?? 3, tracked_phrases: ["packet"], max_tracked_phrase_occurrences: -1, repeated_ngram_size: 5, max_repeated_ngram_occurrences: -1 },
      outline_review: mode.id === "auto_research_agentic"
        ? { enabled: true, max_rounds: opts.outlineReviewMaxRounds ?? 2, approval_mode: opts.outlineApprovalMode ?? "auto" }
        : { enabled: false, max_rounds: opts.outlineReviewMaxRounds ?? 2, approval_mode: opts.outlineApprovalMode ?? "auto" },
      verification: { max_sources: opts.verificationMaxSources ?? (isResearchMode ? selectedPaperProfile.researchBudget.verificationMaxSources : 30) },
      corpus_gates: mode.id === "auto_research_agentic"
        ? selectedPaperProfile.corpusGates
        : { min_candidates: 40, min_sources_per_taxonomy_cell: 1, min_core_sources: 6, min_recent_ratio: 0.1, min_source_type_diversity: 1, min_landmark_coverage_ratio: 0, min_landmark_citation_coverage_ratio: 0, max_landmark_candidates: 20 },
      writing_strategy: writingStrategy,
      retrieval: { backend: "sqlite_fts", embedding_model: "text-embedding-3-small" },
    },
    writing: {
      ...(language ? { language } : {}),
      ...(targetLengthWords ? { target_length_words: targetLengthWords } : {}),
      ...(opts.genre ? { genre: opts.genre } : {}),
      ...(opts.audience ? { audience: opts.audience } : {}),
      ...(opts.styleInstructions ? { style_instructions: opts.styleInstructions } : {}),
      ...(opts.referenceInstructions ? { reference_instructions: opts.referenceInstructions } : {}),
      reference_links: opts.referenceLinks ?? [],
      reference_files: opts.referenceFiles ?? [],
      output_formats: opts.outputFormats ?? ["markdown"],
    },
    publication: {
      target: opts.publication?.target ?? "arxiv",
      anonymous: opts.publication?.anonymous ?? false,
      // The 60-page contract belongs to the long literature-survey flagship.
      // Literature-driven empirical papers share literature evidence defaults,
      // but their length is governed by the explicit manuscript target because
      // methods/results density differs materially from a survey.
      ...(opts.publication?.minPages !== undefined
        ? { min_pages: opts.publication.minPages }
        : mode.id === "auto_research_agentic" && opts.researchPaperKind !== "empirical" && selectedPaperProfile.minPages
          ? { min_pages: selectedPaperProfile.minPages }
          : {}),
      ...(opts.publication?.pageLimit ? { page_limit: opts.publication.pageLimit } : {}),
      required_sections: opts.publication?.requiredSections ?? [],
      ...(opts.publication?.templateDir ? { template_dir: opts.publication.templateDir } : {}),
      ...(opts.publication?.documentClass ? { document_class: opts.publication.documentClass } : {}),
      document_class_options: opts.publication?.documentClassOptions ?? [],
      presentation: {
        citation_style: opts.publication?.citationStyle ?? (workflowProfile === "deep" ? "author_year" : "numeric"),
        // Run counters are operational telemetry, not paper content. Keep
        // them in reports/ and require an explicit author decision for any
        // venue-specific disclosure in the manuscript.
        show_production_statistics: false,
        disclosure: {
          enabled: false,
          provenance: { enabled: false, include_longwrite: true, include_malaclaw: true, include_runtime_models: true },
        },
      },
    },
    figures: {
      // No count target for any mode. A quota makes the artifact planner
      // manufacture something to satisfy it; relevance is gated instead by
      // source binding and a required insight on whatever it does select.
      quality_gates: mode.id === "auto_research_agentic"
        ? selectedPaperProfile.figureGates
        : { min_figures: 0, min_tables: 0, min_comparative_tables: 0, min_verified_metadata_plots: 0, max_nanobanana_illustrations: 1, require_insight_statements: false },
      // Flagship research papers enable the conceptual-illustration backend so
      // the visual planner can use it without a project-local schema edit.
      // Paid generation remains separately key-, budget-, and approval-gated.
      backends: { nanobanana: { enabled: mode.id === "auto_research_agentic", budget_usd: 2.0, requires_approval: true } },
    },
    ...(opts.runLimits ? { run_limits: opts.runLimits } : {}),
    // Mirrors the compiler's own guard for the outline-review stages
    // (agentic mode, screening enabled, and a provider that is not the seed
    // rehearsal). An override for a stage this configuration cannot compile
    // is rejected at compile time, so it must not be written here.
    execution: isResearchMode
      ? flagshipExecutionConfig(mode.id === "auto_research_agentic" && researchProvider !== "seed")
      : { stage_overrides: {} },
    review: {
      cadence: opts.reviewCadence ?? "manual",
      time: opts.reviewTime ?? "08:00",
      interval_hours: opts.reviewIntervalHours ?? 4,
      batch_approvals: opts.batchApprovals ?? false,
    },
  };
}

export async function scaffoldWorkspace(opts: ScaffoldOptions): Promise<string[]> {
  requireSupportedNode("Creating a LongWrite workspace");
  const { mode, targetDir } = opts;
  const isResearchMode = mode.artifact_type === "research_paper";
  const selectedPaperProfile = paperProfile(opts.researchPaperProfile);
  const workflowProfile = opts.researchWorkflowProfile
    ? researchWorkflowProfile(opts.researchWorkflowProfile)
    : (isResearchMode ? selectedPaperProfile.defaultWorkflowProfile : mode.default_workflow_profile ?? "standard");
  // The initial Malaclaw manifest and longwrite.yaml must name the same
  // provider. A standard repository-study still needs live research, even
  // though its workflow budget is smaller than a deep literature survey.
  const researchProvider = opts.researchProvider ?? (isResearchMode || mode.default_workflow_profile === "deep" ? "multi" : "seed");
  // auto_research_agentic is the only research-paper mode; every research
  // workspace uses the release-grade defaults.
  const defaultWritingStrategy = isResearchMode
    ? "llm_sections"
    : "scaffold_then_revise";
  const writingStrategy = opts.researchWritingStrategy ?? defaultWritingStrategy;
  const defaultResearchCandidates = isResearchMode ? selectedPaperProfile.researchBudget.targetCandidates : 100;
  const defaultResearchQueryBudget = isResearchMode ? selectedPaperProfile.researchBudget.queryBudget : 24;
  const requireLiveUrls = isResearchMode;
  const runtimeProfile = await loadRuntimeProfileIfSelected(opts.runtimeProfile);
  const manifestPath = path.join(targetDir, "malaclaw.yaml");
  try {
    await fs.access(manifestPath);
    throw new Error(`Refusing to scaffold: ${manifestPath} already exists`);
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("Refusing")) throw err;
  }

  const created: string[] = [];
  await fs.mkdir(targetDir, { recursive: true });
  for (const dir of WORKSPACE_DIRS) {
    await fs.mkdir(path.join(targetDir, dir), { recursive: true });
    created.push(`${dir}/`);
  }
  created.push(...await ensureWorkspaceEnvFiles(targetDir));

  // Style/language directives live in the brief because every writing stage
  // takes project_brief.md as an input — this is how they reach the workers.
  // Research papers and technical books stay English unless the user says
  // otherwise; only novels auto-detect the topic's language.
  const language = mode.artifact_type === "novel"
    ? detectLanguage(opts.topic, opts.language)
    : opts.language?.trim() || undefined;
  const defaultTargetLengthWords = mode.id === "auto_research_agentic" ? selectedPaperProfile.targetWords : undefined;
  const targetLengthWords = opts.targetLengthWords ?? defaultTargetLengthWords;
  const directives = [
    ...((opts.authors ?? []).map((author) => `- Author: ${author.name}${author.email ? ` <${author.email}>` : ""}`)),
    ...(language ? [`- Language: write ALL prose, reviews, and artifacts in ${language}.`] : []),
    ...(opts.genre ? [`- Genre: ${opts.genre}`] : []),
    ...(opts.audience ? [`- Audience: ${opts.audience}`] : []),
    ...(targetLengthWords ? [`- Target length: about ${targetLengthWords} words total.`] : []),
    ...(mode.artifact_type === "research_paper" ? [`- Research paper kind: ${opts.researchPaperKind ?? "survey"}; paper profile: ${opts.researchPaperProfile ?? "flagship_long_paper"}.`] : []),
    ...(mode.artifact_type === "research_paper" ? [`- Publication target: ${opts.publication?.target ?? "arxiv"}${opts.publication?.anonymous ? " (anonymous)" : ""}.`] : []),
    ...(opts.publication?.requiredSections?.length ? [`- Required submission sections: ${opts.publication.requiredSections.join(", ")}.`] : []),
    `- Research target: ${opts.researchTargetCandidates ?? defaultResearchCandidates} candidates across up to ${opts.researchQueryBudget ?? defaultResearchQueryBudget} queries.`,
    ...((opts.taxonomy ?? []).map((term) => `- Taxonomy coverage cell: ${term}`)),
    ...(opts.styleInstructions ? [`- Style: ${opts.styleInstructions}`] : []),
    ...(opts.referenceInstructions ? [`- Reference-use instructions: ${opts.referenceInstructions}`] : []),
    ...((opts.referenceLinks ?? []).map((link) => `- Reference link: ${link}`)),
    ...((opts.referenceFiles ?? []).map((file) => `- Reference file: ${file}`)),
    ...((opts.referenceLinks?.length || opts.referenceFiles?.length) ? [
      "- Reference-use policy: Recognized arXiv, DOI, and OpenReview links are authoritative scholarly seeds and must resolve exactly through the research pipeline before citation. Other links/files remain context for scope, terminology, or style and are not citable evidence until independently retrieved and validated.",
      "- Reference-file access: Prefer files copied into this workspace under references/. External absolute paths may be unavailable to a headless runtime.",
    ] : []),
  ];
  const brief =
    `# Project Brief\n\n` +
    `Mode: ${mode.name} (${mode.id})\n` +
    `Artifact: ${mode.artifact_type}\n\n` +
    `## Topic\n\n${opts.topic ?? "TODO: describe what you want to write."}\n` +
    (directives.length > 0 ? `\n## Style and Language\n\n${directives.join("\n")}\n` : "");
  await writeGenerated(targetDir, GENERATED_FILES.find((file) => file.path === "project_brief.md")!, brief);
  created.push("project_brief.md");

  const longwriteConfig = await buildProjectConfigDocument(opts);
  // A new SURVEY workspace is brief-driven from its first commit:
  // project-brief.yaml is the canonical, user-editable configuration, and
  // longwrite.yaml / malaclaw.yaml / project_brief.md are generated from it.
  // They are stamped here so the first sync sees valid provenance instead of
  // reporting the scaffold's own output as a hand-edited conflict.
  //
  // Empirical papers are deliberately excluded. Their configuration is
  // authored by `maliang` after scaffolding — it pins an experiment manifest
  // and codebase/input ids that the brief does not model — so for them
  // longwrite.yaml remains canonical and a brief would be a second source of
  // truth that loses those pins on the next regeneration.
  const briefDriven = isResearchMode && opts.researchPaperKind !== "empirical";
  if (briefDriven) {
    await writeBrief(targetDir, await briefFromScaffoldOptions(opts));
    created.push("project-brief.yaml");
  }
  await writeGenerated(targetDir, GENERATED_FILES.find((file) => file.path === "longwrite.yaml")!, stringifyYaml(longwriteConfig));
  created.push("longwrite.yaml");

  const manifest = compileModeToManifest(mode, {
    projectId: opts.projectId,
    projectName: opts.projectName,
    topic: opts.topic,
    researchProvider,
    runtimeProfile,
    runLimits: opts.runLimits,
    stageOverrides: {},
    researchPolicy: {
      briefDriven,
      workflowProfile,
      targetCandidates: opts.researchTargetCandidates ?? defaultResearchCandidates,
      queryBudget: opts.researchQueryBudget ?? defaultResearchQueryBudget,
      taxonomy: opts.taxonomy ?? [],
      paperProfile: opts.researchPaperProfile ?? "flagship_long_paper",
      codebases: opts.codebases ?? [],
      codebaseDiscovery: {
        enabled: opts.codebaseDiscovery?.enabled ?? false,
        queryBudget: opts.codebaseDiscovery?.query_budget ?? 10,
        maxCandidates: opts.codebaseDiscovery?.max_candidates ?? 40,
        maxReadmeFetches: opts.codebaseDiscovery?.max_readme_fetches ?? 12,
        maxSelected: opts.codebaseDiscovery?.max_selected ?? 8,
        requireLicense: opts.codebaseDiscovery?.require_license ?? true,
        includeArchived: opts.codebaseDiscovery?.include_archived ?? false,
        languages: opts.codebaseDiscovery?.languages ?? [],
      },
      fulltextMaxSources: isResearchMode ? selectedPaperProfile.researchBudget.fulltextMaxSources : 40,
      allowPdfDownload: true,
      semanticScreenEnabled: mode.id === "auto_research_agentic",
      outlineReviewEnabled: mode.id === "auto_research_agentic",
      outlineReviewMaxRounds: 2,
      outlineApprovalMode: "auto",
      improvementMaxRounds: 3,
      verificationMaxSources: isResearchMode ? selectedPaperProfile.researchBudget.verificationMaxSources : 30,
      writingStrategy,
      experiment: {
        enabled: opts.researchPaperKind === "empirical",
        // An empirical workspace is intentionally not runnable until the
        // operator imports an audited LongExperiment bundle and pins this.
        manifestPath: undefined,
      },
    },
  });
  created.push(...await writeEvidenceSchemas(targetDir));
  await writeGenerated(targetDir, GENERATED_FILES.find((file) => file.path === "malaclaw.yaml")!, manifestToYaml(manifest));
  created.push("malaclaw.yaml");

  // A brief-driven workspace must be synchronized the moment it is created.
  // The direct scaffold above is useful for non-brief projects, but it cannot
  // be allowed to become a second compiler for survey projects: the brief
  // compiler adds derived limits, execution defaults, and the final manifest
  // shape.  Before this reconciliation, a brand-new `maliang init` workspace
  // could fail its first `maliang run` with an "unsynchronized" error even
  // though its author had changed nothing.  Reuse the same all-or-nothing
  // publication path as the public `maliang sync` command so the first run
  // executes exactly what the brief describes.
  if (briefDriven) {
    const { syncWorkspace } = await import("./sync.js");
    const result = await syncWorkspace(targetDir);
    if (result.conflicts.length > 0) {
      throw new Error(`New brief-driven workspace could not be synchronized: ${result.conflicts.map((item) => item.path).join(", ")}`);
    }
  }

  // Compile LongWrite-owned role profiles into roles/<id>.md — MalaClaw injects these
  // into every stage prompt for the matching owner, so owners are real
  // personas with boundaries, not labels.
  const rolesDir = path.join(targetDir, "roles");
  await fs.mkdir(rolesDir, { recursive: true });
  const agentTemplateDir = roleProfilesDir();
  for (const entry of (await fs.readdir(agentTemplateDir)).filter((e) => e.endsWith(".yaml")).sort()) {
    const agent = parseAgentTemplate(await fs.readFile(path.join(agentTemplateDir, entry), "utf-8"));
    if (!agent) continue;
    const lines = [
      `# ${agent.name ?? agent.id}`,
      "",
      agent.persona ?? "",
      ...(agent.tone ? ["", `Tone: ${agent.tone}`] : []),
      ...(agent.boundaries.length > 0
        ? ["", "Boundaries (non-negotiable):", ...agent.boundaries.map((b) => `- ${b}`)]
        : []),
      "",
    ];
    await fs.writeFile(path.join(rolesDir, `${agent.id}.md`), lines.join("\n"), "utf-8");
  }
  created.push("roles/");

  // Dry-run fixtures: MalaClaw's DryRunRuntime copies
  // .malaclaw/fixtures/units/<unitKey>/<output> (then .malaclaw/fixtures/<output>)
  // when producing outputs, so the free `--runtime dry-run` pass survives the
  // domain validators. Scorecard ladders improve per round so quality loops
  // demonstrate real behavior (caps hold; the loop stops early on merit).
  const fixturesRoot = path.join(targetDir, ".malaclaw", "fixtures");
  const dims = dimensionsForArtifact(mode.artifact_type, opts.researchPaperKind ?? "survey");
  const writeScorecardLadder = async (entries: Array<{ rel: string; score: number; detail: string }>) => {
    for (const fixture of entries) {
      const dir = path.join(fixturesRoot, fixture.rel, "reviews");
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        path.join(dir, "scorecard.json"),
        JSON.stringify({
          version: 1,
          personas: ["experimentalist", "theorist", "newcomer"].map((id) => ({
            id,
            scores: Object.fromEntries(dims.map((d) => [d, fixture.score])),
            weaknesses: [{ category: "coverage", detail: fixture.detail, severity: "minor" }],
          })),
        }, null, 2),
        "utf-8",
      );
    }
  };

  if (mode.artifact_type === "research_paper") {
    // Dry-run fixture: a valid search plan so the free pass survives the
    // planner validator and plan-driven recall.
    const planDir = path.join(fixturesRoot, "sources");
    await fs.mkdir(planDir, { recursive: true });
    await fs.writeFile(
      path.join(planDir, "search-plan.json"),
      JSON.stringify({
        version: 1,
        topic: opts.topic ?? "unspecified topic",
        query_variants: [opts.topic ?? "unspecified topic"],
        taxonomy_cells: (opts.taxonomy ?? []).map((cell) => ({
          cell,
          query_variants: [
            `${opts.topic ?? "unspecified topic"} ${cell}`,
            `${cell} survey taxonomy`,
            `${cell} benchmark evidence`,
          ],
        })),
        exclusion_terms: [],
        venue_priorities: [],
        rationale: "dry-run fixture: single topic-derived query",
      }, null, 2),
      "utf-8",
    );
    const landmarkDir = path.join(fixturesRoot, "research");
    await fs.mkdir(landmarkDir, { recursive: true });
    await fs.writeFile(
      path.join(landmarkDir, "landmark-candidates.json"),
      JSON.stringify({
        version: 1,
        candidates: [{
          name: "Dry-run representative landmark",
          why_canonical: "A deterministic fixture used only to exercise the landmark contract without live research.",
          confidence: "medium",
        }],
      }, null, 2),
      "utf-8",
    );
    // Dry-run fixture: a schema-valid diagnosis, so the corrective path the
    // kernel takes when an objective comes back unmet can actually complete on
    // the free pass. Without one the diagnosis stage fails its own validator
    // and the run stops at the transition it was meant to rehearse.
    const diagnosisDir = path.join(fixturesRoot, "reviews");
    await fs.mkdir(diagnosisDir, { recursive: true });
    await fs.writeFile(
      path.join(diagnosisDir, "diagnosis.json"),
      JSON.stringify({
        version: 1,
        objective: "dry-run objective",
        // `operator_required`, because it is the one decision that is
        // applicable to WHATEVER objective a dry run happens to fail on. A
        // fixture naming a fixed next_effect is a strategy for one gate and an
        // unroutable triple for every other, so the rehearsal failed on the
        // corrective step it exists to rehearse. The kernel still consumes this
        // decision — it raises an operator block and stops — which is exactly
        // what a dry run should demonstrate.
        decision: "operator_required",
        operator_question: "Dry-run fixture: which strategy should this objective be retried with?",
        detail: "dry-run fixture: no automated strategy remains for this objective.",
      }, null, 2),
      "utf-8",
    );
    await fs.writeFile(
      path.join(fixturesRoot, "outline.json"),
      JSON.stringify({
        sections: [
          { id: "section-1", title: "Background and Scope", keywords: ["memory", "planning"] },
          { id: "section-2", title: "Methods and Evidence", keywords: ["retrieval", "evaluation"] },
        ],
      }, null, 2),
      "utf-8",
    );
    if ((opts.codebases?.length ?? 0) > 0) {
      const chapterFixtureDir = path.join(fixturesRoot, "chapters");
      await fs.mkdir(chapterFixtureDir, { recursive: true });
      const primaryMarkers = opts.codebases!
        .filter((codebase) => codebase.role === "primary_artifact")
        .map((codebase) => `[codebase:${codebase.id}]`)
        .join(" ");
      await fs.writeFile(path.join(chapterFixtureDir, "section-1.md"), [
        "# Background and Scope", "",
        `This dry-run fixture exercises the pinned-software citation channel ${primaryMarkers}.`, "",
        "It is control-plane prose only and makes no claim about execution results.", "",
      ].join("\n"), "utf8");
      await fs.writeFile(path.join(chapterFixtureDir, "section-2.md"), [
        "# Methods and Evidence", "",
        "This dry-run fixture preserves the separation between software evidence and scholarly evidence.", "",
      ].join("\n"), "utf8");
    }
    // LLM-owned planning/judging stages still need schema-valid output in a
    // free dry run. These fixtures exercise the same placement and claim-gate
    // contracts as a real worker, rather than relying on DryRunRuntime's
    // generic JSON/Markdown placeholders.
    const figuresFixtureDir = path.join(fixturesRoot, "figures");
    await fs.mkdir(figuresFixtureDir, { recursive: true });
    await fs.writeFile(
      path.join(figuresFixtureDir, "placement-plan.json"),
      JSON.stringify({
        version: 1,
        placements: [
          { id: "source-years", placement: { section_id: "section-1", discussion: "The corpus chronology clarifies the evidence base." } },
          { id: "evidence-profile", placement: { section_id: "section-1", discussion: "The evidence-depth distribution qualifies the survey's synthesis." } },
        ],
      }, null, 2),
      "utf-8",
    );
    const reviewFixtureDir = path.join(fixturesRoot, "reviews");
    await fs.mkdir(reviewFixtureDir, { recursive: true });
    await fs.writeFile(
      path.join(reviewFixtureDir, "claim-judgments.jsonl"),
      `${JSON.stringify({
        source_id: "source-1",
        chapter: "section-1",
        claim: "The dry-run claim is supported by its assigned evidence packet.",
        verdict: "entailed",
      })}\n`,
      "utf-8",
    );
    if (mode.id === "auto_research_agentic") {
      // The agentic workflow has an additional LLM-owned control-plane output.
      // Keep dry-run coverage honest: this fixture selects a declared action,
      // so CI exercises validation and materialization by MalaClaw's bounded
      // dispatcher instead of merely skipping the adaptive branch.
      await fs.writeFile(
        path.join(reviewFixtureDir, "artifact-plan.json"),
        JSON.stringify({ version: 1, intents: [] }, null, 2),
        "utf-8",
      );
      await fs.writeFile(
        path.join(reviewFixtureDir, "action-plan.json"),
        JSON.stringify({
          version: 1,
          findings: [{
            id: "coverage-gap",
            severity: "minor",
            summary: "The fixture review requests a narrowly scoped prose revision.",
          }],
          actions: [{
            id: "revise-fixture",
            tool: "revise_sections",
            finding_ids: ["coverage-gap"],
            rationale: "Exercise the allowlisted revision action during the dry-run control-plane check.",
            acceptance_criteria: [{ metric: "cited_sources", target: 1 }],
          }],
        }, null, 2),
        "utf-8",
      );
    }
    await writeScorecardLadder([
      // Ladder: r1 5.8 -> 6.8 (within +1.5 cap), r2 7.4 -> 8.0 meets stop_when.
      { rel: "units/quality_loop-r1-review", score: 5.8, detail: "dry-run round 1 review" },
      { rel: "units/quality_loop-r1-revise", score: 6.8, detail: "dry-run round 1 revision" },
      { rel: "units/quality_loop-r2-review", score: 7.4, detail: "dry-run round 2 review" },
      { rel: "units/quality_loop-r2-revise", score: 8.0, detail: "dry-run round 2 revision" },
      // The shared fixture is the fallback for loop implementations that do
      // not expose a round-specific key to the dry-run runtime. Round one is
      // still capped at 7.0 by the deterministic scorer; the following
      // revision validation reaches 8.0 without bypassing that guard.
      { rel: "", score: 8.0, detail: "dry-run publication-ready review" },
    ]);
    created.push(".malaclaw/fixtures/ (dry-run scorecard ladder)");
  }

  if (mode.id === "novel" || mode.id === "technical_book") {
    // The creative stages run on LLM runtimes now, so dry runs need a full
    // consistent artifact set to satisfy the structural validators. The
    // deterministic stage writers act as fixture factories: they generate a
    // coherent bible/outline/chapter/report set into the fixtures root,
    // which the dry-run runtime copies per declared output.
    await fs.mkdir(fixturesRoot, { recursive: true });
    // Seed the fixture factory with the workspace config so topic/genre/style
    // flow into the generated fixtures.
    await fs.copyFile(path.join(targetDir, "longwrite.yaml"), path.join(fixturesRoot, "longwrite.yaml"));
    const writer = mode.id === "novel" ? writeNovelStage : writeTechnicalBookStage;
    const isConcrete = (out: string) => !out.includes("*") && !out.includes("{{");

    const stages = (mode.workflow as { stages: Array<Record<string, unknown>> }).stages;
    const runStageOutputs = async (outputs: string[]) => {
      const concrete = outputs.filter(isConcrete).filter((o) => o !== "reviews/scorecard.json");
      if (concrete.length > 0) await writer(fixturesRoot, concrete);
    };
    for (const stage of stages) {
      if (Array.isArray(stage.stages)) {
        for (const child of stage.stages as Array<Record<string, unknown>>) {
          await runStageOutputs(declaredOutputPaths(child));
        }
        continue;
      }
      if (Array.isArray(stage.steps)) {
        // Expand {{chapter.id}} templates against the outline the writer
        // itself generated, so chapters and arcs stay consistent.
        const outlineRaw = await fs.readFile(path.join(fixturesRoot, "outline.json"), "utf-8").catch(() => "{}");
        const ids = ((JSON.parse(outlineRaw) as { chapters?: Array<{ id?: string }> }).chapters ?? [])
          .map((c) => c.id)
          .filter((id): id is string => typeof id === "string");
        for (const id of ids) {
          for (const step of stage.steps as Array<Record<string, unknown>>) {
            const outputs = declaredOutputPaths(step)
              .map((o) => o.replaceAll("{{chapter.id}}", id).replaceAll("{{item.id}}", id));
            await runStageOutputs(outputs);
          }
        }
        continue;
      }
      await runStageOutputs(declaredOutputPaths(stage));
    }
    await fs.rm(path.join(fixturesRoot, "longwrite.yaml"), { force: true });

    await writeScorecardLadder([
      // max_rounds is 2: r1 6.4 -> 7.2, r2 7.8 -> 8.2 meets stop_when 8.0.
      { rel: "units/quality_loop-r1-feedback_review", score: 6.4, detail: "dry-run round 1 review" },
      { rel: "units/quality_loop-r1-revise", score: 7.2, detail: "dry-run round 1 revision" },
      { rel: "units/quality_loop-r2-feedback_review", score: 7.8, detail: "dry-run round 2 review" },
      { rel: "units/quality_loop-r2-revise", score: 8.2, detail: "dry-run round 2 revision" },
      { rel: "", score: 6, detail: "dry-run placeholder review" },
    ]);
    created.push(".malaclaw/fixtures/ (dry-run artifact set + scorecard ladder)");
  }

  const readme =
    `# ${opts.projectName ?? opts.projectId}\n\n` +
    `A ${mode.name} workspace generated by \`longwrite init\`.\n\n` +
    "```bash\n" +
    "malaclaw validate\n" +
    "malaclaw flow run --runtime dry-run\n" +
    "malaclaw flow report\n" +
    "```\n";
  await fs.writeFile(path.join(targetDir, "README.md"), readme, "utf-8");
  created.push("README.md");

  return created;
}
