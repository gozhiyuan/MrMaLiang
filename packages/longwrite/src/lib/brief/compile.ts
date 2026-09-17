import { paperProfile, type PaperProfileId } from "../paper-profiles.js";
import type { ScaffoldOptions } from "../scaffold.js";
import type { EffortPreset, PaperBrief } from "./schema.js";

/**
 * Turn a paper brief into a bounded, valid component configuration.
 *
 * Everything here is deterministic. The brief may be drafted by a person or
 * by an authoring skill; neither is allowed to hand the engine an arbitrary
 * execution graph, and neither can widen a limit by phrasing a request well.
 * The brief expresses intent; this file decides what that costs.
 */

export type EffortLimits = {
  targetCandidates: number;
  queryBudget: number;
  maxEvidenceSources: number;
  fulltextMaxSources: number;
  verificationMaxSources: number;
  improvementMaxRounds: number;
  outlineReviewMaxRounds: number;
  maxRecordedTokens: number;
  maxUnitMinutes: number;
  maxActiveRunMinutes: number;
  workflowProfile: "fast" | "standard" | "deep";
};

/**
 * What each named effort level costs, stated explicitly.
 *
 * A preset that resolved to "whatever the profile defaults to" would be a
 * name with no meaning, and the person choosing it could not tell what they
 * had agreed to. These numbers are the whole definition.
 */
export const EFFORT_LIMITS: Record<EffortPreset, EffortLimits> = {
  quick: {
    targetCandidates: 60, queryBudget: 10, maxEvidenceSources: 10,
    fulltextMaxSources: 14, verificationMaxSources: 12,
    improvementMaxRounds: 1, outlineReviewMaxRounds: 1,
    maxRecordedTokens: 1_500_000, maxUnitMinutes: 20, maxActiveRunMinutes: 120,
    workflowProfile: "fast",
  },
  standard: {
    targetCandidates: 140, queryBudget: 20, maxEvidenceSources: 22,
    fulltextMaxSources: 30, verificationMaxSources: 24,
    improvementMaxRounds: 2, outlineReviewMaxRounds: 2,
    maxRecordedTokens: 5_000_000, maxUnitMinutes: 30, maxActiveRunMinutes: 480,
    workflowProfile: "standard",
  },
  thorough: {
    targetCandidates: 240, queryBudget: 30, maxEvidenceSources: 34,
    fulltextMaxSources: 44, verificationMaxSources: 36,
    improvementMaxRounds: 3, outlineReviewMaxRounds: 2,
    maxRecordedTokens: 12_000_000, maxUnitMinutes: 45, maxActiveRunMinutes: 1_440,
    workflowProfile: "deep",
  },
  exhaustive: {
    targetCandidates: 360, queryBudget: 44, maxEvidenceSources: 48,
    fulltextMaxSources: 64, verificationMaxSources: 48,
    improvementMaxRounds: 4, outlineReviewMaxRounds: 3,
    maxRecordedTokens: 30_000_000, maxUnitMinutes: 60, maxActiveRunMinutes: 4_320,
    workflowProfile: "deep",
  },
};

/** One explicit cap applied to one preset value: the tighter wins. */
function cap(presetValue: number, stated: number | undefined): number {
  return stated === undefined ? presetValue : Math.min(presetValue, stated);
}

/**
 * Resolve the preset against the brief's explicit budget.
 *
 * Always the minimum. Choosing "exhaustive" alongside
 * `budget.max_recorded_tokens: 2_000_000` yields two million — the preset is
 * a request for depth, not authorization to spend more than was allowed.
 * A brief can therefore never talk its way into a larger budget.
 */
export function resolveEffort(brief: PaperBrief): EffortLimits {
  const preset = EFFORT_LIMITS[brief.effort];
  const sources = brief.budget.max_sources;
  return {
    ...preset,
    targetCandidates: cap(preset.targetCandidates, sources === undefined ? undefined : sources * 3),
    maxEvidenceSources: cap(preset.maxEvidenceSources, sources),
    fulltextMaxSources: cap(preset.fulltextMaxSources, sources),
    verificationMaxSources: cap(preset.verificationMaxSources, sources),
    maxRecordedTokens: cap(preset.maxRecordedTokens, brief.budget.max_recorded_tokens),
    maxUnitMinutes: cap(preset.maxUnitMinutes, brief.budget.max_unit_minutes),
    maxActiveRunMinutes: cap(preset.maxActiveRunMinutes, brief.budget.max_active_run_minutes),
  };
}

/** A repository-backed brief needs a profile whose gates expect code evidence. */
export function resolvePaperProfile(brief: PaperBrief): PaperProfileId {
  const long = (brief.length.target_words ?? 0) >= 20_000 || (brief.length.min_pages ?? 0) >= 25;
  const repository = brief.materials.repositories.length > 0;
  if (repository) return long ? "flagship_long_github_paper" : "flagship_short_github_paper";
  return long ? "flagship_long_paper" : "flagship_short_paper";
}

/** A project id derived from the topic, so a brief alone is enough to start. */
export function deriveProjectId(brief: PaperBrief): string {
  const slug = (brief.research_question ?? brief.topic)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .split("-")
    .filter(Boolean)
    .slice(0, 6)
    .join("-");
  // ProjectId requires a leading letter.
  return /^[a-z]/.test(slug) ? slug.slice(0, 60) : `paper-${slug}`.slice(0, 60);
}

export type BriefScaffoldOptions = Omit<ScaffoldOptions, "mode" | "targetDir">;

export type CompiledBrief = {
  /** Options for the ONE project-config builder in scaffold.ts. */
  scaffold: BriefScaffoldOptions;
  limits: EffortLimits;
  paperProfileId: PaperProfileId;
  /** Things the brief asked for that this build cannot do. Never silently dropped. */
  unsupported: string[];
  /** Things the compiler chose that the brief did not state. */
  assumptions: string[];
};

/**
 * Compile a validated brief into scaffold options.
 *
 * Deliberately NOT into a configuration document. `buildProjectConfigDocument`
 * is the single definition of what a project's configuration is, and it
 * derives release gates, corpus gates and figure gates from the paper
 * profile. A brief compiler that produced YAML directly would have silently
 * dropped all of those.
 */
export function compileBrief(brief: PaperBrief): CompiledBrief {
  const limits = resolveEffort(brief);
  const paperProfileId = resolvePaperProfile(brief);
  const profile = paperProfile(paperProfileId);
  const unsupported: string[] = [];
  const assumptions: string[] = [];

  if (brief.kind === "empirical" && brief.materials.results.length === 0) {
    // Refusing outright would be wrong — an empirical project is scaffolded
    // before its results exist — but presenting the paper as runnable now
    // would be worse.
    unsupported.push(
      "An empirical paper needs an audited experiment bundle before it can run. "
      + "The workspace scaffolds, but execution is blocked until one is imported.",
    );
  }
  if (brief.kind === "survey" && brief.materials.results.length > 0) {
    unsupported.push(
      "Results were supplied for a survey. A survey reports other people's evidence; "
      + "set kind: empirical to have your own results written up.",
    );
  }
  if ((brief.length.min_pages !== undefined || brief.length.max_pages !== undefined)
    && !brief.length.formats.includes("pdf")) {
    unsupported.push("A page target needs a pdf output format; markdown alone has no pages.");
  }
  if (brief.length.min_pages !== undefined && brief.length.max_pages !== undefined
    && brief.length.min_pages > brief.length.max_pages) {
    // Refused rather than silently resolved: picking one of two contradictory
    // limits decides for the author which of them they did not mean.
    unsupported.push(
      `length.min_pages (${brief.length.min_pages}) exceeds length.max_pages (${brief.length.max_pages}); `
      + "a manuscript cannot be both longer than and shorter than the same bound.",
    );
  }

  if (brief.length.target_words === undefined && brief.length.min_pages === undefined) {
    assumptions.push(`No length was given; using the ${paperProfileId} profile's ${profile.targetWords} words.`);
  }
  if (brief.audience === undefined) {
    assumptions.push("No audience was given; writing for a technically literate reader in the field.");
  }
  if (brief.provider === "seed") {
    unsupported.push(
      "provider: seed builds the corpus from fixtures. This is an offline rehearsal of the "
      + "control plane, not a real paper — the compiled workflow has no evidence certification "
      + "chain and no outline review.",
    );
  }
  if (brief.materials.references.length === 0 && brief.kind === "survey") {
    assumptions.push("No references were supplied; the corpus will be built entirely by search.");
  }
  if (Object.keys(brief.advanced).length > 0) {
    assumptions.push(`Advanced overrides applied: ${Object.keys(brief.advanced).join(", ")}.`);
  }

  const scaffold: BriefScaffoldOptions = {
    projectId: deriveProjectId(brief),
    projectName: (brief.research_question ?? brief.topic).slice(0, 120),
    authors: brief.authors.map((author) => ({ name: author.name, ...(author.email ? { email: author.email } : {}) })),
    topic: brief.research_question ?? brief.topic,
    // Defaults to `multi`: a brief-based project is a real literature run,
    // and selecting the rehearsal provider silently would build a paper on
    // fixtures. Choosing `seed` is possible but has to be written down.
    researchProvider: brief.provider,
    researchWorkflowProfile: limits.workflowProfile,
    researchPaperKind: brief.kind,
    researchPaperProfile: paperProfileId,
    researchTargetCandidates: limits.targetCandidates,
    researchQueryBudget: limits.queryBudget,
    researchWritingStrategy: "llm_sections",
    // Every limit the effort preset and the explicit budget resolved to.
    // Omitting these let the config builder keep the paper profile's own
    // defaults, so the plan summary described the brief while the compiled
    // workflow described the profile.
    fulltextMaxSources: limits.fulltextMaxSources,
    maxEvidenceSources: limits.maxEvidenceSources,
    maxScreeningCandidates: Math.max(20, Math.round(limits.targetCandidates * 0.6)),
    verificationMaxSources: limits.verificationMaxSources,
    improvementMaxRounds: limits.improvementMaxRounds,
    outlineReviewMaxRounds: limits.outlineReviewMaxRounds,
    outlineApprovalMode: brief.review.outline_approval,
    evidenceDomain: brief.evidence_domain,
    taxonomy: brief.scope.include,
    codebases: brief.materials.repositories.map((source, index) => ({
      // `HEAD` rather than a branch name: a pinned snapshot is taken at
      // ingestion, and guessing "main" is wrong for any repository that
      // never renamed from master.
      id: `repo-${index + 1}`, source, ref: "HEAD", role: "primary_artifact" as const,
    })),
    reviewCadence: brief.review.cadence,
    ...(brief.length.target_words !== undefined ? { targetLengthWords: brief.length.target_words } : {}),
    ...(brief.audience ? { audience: brief.audience } : {}),
    ...(brief.style ? { styleInstructions: brief.style } : {}),
    ...(brief.language ? { language: brief.language } : {}),
    referenceLinks: brief.materials.references,
    referenceFiles: brief.materials.documents,
    outputFormats: [...brief.length.formats],
    ...(brief.length.min_pages !== undefined || brief.length.max_pages !== undefined
      ? {
        publication: {
          ...(brief.length.min_pages !== undefined ? { minPages: brief.length.min_pages } : {}),
          ...(brief.length.max_pages !== undefined ? { pageLimit: brief.length.max_pages } : {}),
        },
      }
      : {}),
    runLimits: {
      max_recorded_tokens: limits.maxRecordedTokens,
      max_unit_minutes: limits.maxUnitMinutes,
      max_active_run_minutes: limits.maxActiveRunMinutes,
      on_limit: "pause",
    },
  };

  return { scaffold, limits, paperProfileId, unsupported, assumptions };
}

/**
 * Apply the brief's `advanced` escape hatch to a built configuration.
 *
 * Applied last and reported in the plan summary, so an override is always
 * visible rather than a silent divergence between the brief and the workflow.
 */
export function applyAdvancedOverrides(
  config: Record<string, unknown>,
  overrides: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...config };
  for (const [key, value] of Object.entries(overrides)) {
    const existing = out[key];
    out[key] = isPlainObject(existing) && isPlainObject(value)
      ? applyAdvancedOverrides(existing, value)
      : value;
  }
  return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
