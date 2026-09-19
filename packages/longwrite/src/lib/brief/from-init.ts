import { EFFORT_LIMITS, compileBrief } from "./compile.js";
import { PaperBrief } from "./schema.js";
import type { EffortPreset } from "./schema.js";
import { buildProjectConfigDocument, type ScaffoldOptions } from "../scaffold.js";
import { paperProfile } from "../paper-profiles.js";

/**
 * Derive a starting brief from `longwrite init` flags.
 *
 * The CLI keeps its full flag surface, but a new survey workspace is
 * brief-driven from the first commit: the flags become a brief, and the
 * brief is what the configuration is generated from.
 *
 * That substitution has to be LOSSLESS, and the first version was not. The
 * brief models a topic, a scope, an effort preset and a budget; it does not
 * model a project id, a research provider, a paper profile, an exact query
 * budget or a pinned repository revision. Deriving those from the brief
 * instead of preserving them meant that the first `sync` — with nobody
 * having touched the brief — silently changed an explicitly configured
 * project: a chosen `seed` provider became `multi`, a long-paper profile
 * became short, a query budget of seven became twenty, and the project id
 * changed underneath the workspace.
 *
 * So the conversion is defined by its round trip rather than by a field
 * mapping. Compile the derived brief, compare against what the init options
 * themselves compile to, and record every difference in `advanced:` — the
 * block that exists precisely for settings the brief does not model, and
 * that the plan summary reports. Whatever the brief cannot express is
 * preserved verbatim, and the round trip is exact by construction rather
 * than by a list somebody has to remember to extend.
 */

/** The named effort whose breadth is closest to what the flags asked for. */
function nearestEffort(targetCandidates: number | undefined): EffortPreset {
  if (targetCandidates === undefined) return "standard";
  let best: EffortPreset = "standard";
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const [name, limits] of Object.entries(EFFORT_LIMITS) as Array<[EffortPreset, { targetCandidates: number }]>) {
    const distance = Math.abs(limits.targetCandidates - targetCandidates);
    if (distance < bestDistance) { best = name; bestDistance = distance; }
  }
  return best;
}

/** The brief's own fields, before anything is preserved into `advanced`. */
function baseBrief(opts: ScaffoldOptions): PaperBrief {
  const formats = opts.outputFormats && opts.outputFormats.length > 0 ? opts.outputFormats : ["markdown" as const];
  return PaperBrief.parse({
    version: 1,
    topic: opts.topic ?? "TODO: describe the paper you want written.",
    kind: opts.researchPaperKind ?? "survey",
    project_id: opts.projectId,
    // `longwrite init` has always selected the long-paper profile when no
    // flag is supplied. State that choice in the brief instead of letting a
    // later sync re-infer a short profile from an otherwise empty length.
    paper_profile: opts.researchPaperProfile ?? "flagship_long_paper",
    ...(opts.researchProvider ? { provider: opts.researchProvider } : {}),
    scope: { include: opts.taxonomy ?? [], exclude: [] },
    ...(opts.audience ? { audience: opts.audience } : {}),
    ...(opts.language ? { language: opts.language } : {}),
    ...(opts.styleInstructions ? { style: opts.styleInstructions } : {}),
    materials: {
      references: opts.referenceLinks ?? [],
      documents: opts.referenceFiles ?? [],
      repositories: (opts.codebases ?? []).map((codebase) => codebase.source),
      results: [],
    },
    length: {
      ...(opts.targetLengthWords !== undefined ? { target_words: opts.targetLengthWords } : {}),
      ...(opts.publication?.minPages !== undefined ? { min_pages: opts.publication.minPages } : {}),
      ...(opts.publication?.pageLimit !== undefined ? { max_pages: opts.publication.pageLimit } : {}),
      formats,
    },
    effort: nearestEffort(opts.researchTargetCandidates),
    // Explicit flags are recorded as hard ceilings, never as a preset. A
    // preset may lower them; it must never raise what the operator set.
    budget: {
      ...(opts.runLimits?.max_recorded_tokens !== undefined ? { max_recorded_tokens: opts.runLimits.max_recorded_tokens } : {}),
      ...(opts.runLimits?.max_unit_minutes !== undefined ? { max_unit_minutes: opts.runLimits.max_unit_minutes } : {}),
      ...(opts.runLimits?.max_active_run_minutes !== undefined ? { max_active_run_minutes: opts.runLimits.max_active_run_minutes } : {}),
    },
    review: {
      outline_approval: opts.outlineApprovalMode ?? "auto",
      cadence: opts.reviewCadence ?? "manual",
    },
    ...(opts.evidenceDomain ? { evidence_domain: opts.evidenceDomain } : {}),
    authors: opts.authors ?? [],
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Every leaf of `target` that `derived` does not already produce.
 *
 * Arrays and primitives are replaced wholesale; only objects are walked.
 * That matches how `applyAdvancedOverrides` merges, so what comes out of
 * here is exactly what has to go in to close the gap.
 */
function preservationOverrides(target: unknown, derived: unknown): unknown | undefined {
  if (isPlainObject(target) && isPlainObject(derived)) {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(target)) {
      const difference = preservationOverrides(value, derived[key]);
      if (difference !== undefined) out[key] = difference;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }
  return JSON.stringify(target) === JSON.stringify(derived) ? undefined : target;
}

/** Remove an object path and prune the now-empty parent objects. */
function removePath(value: Record<string, unknown>, parts: string[]): void {
  const [head, ...tail] = parts;
  if (!head) return;
  if (tail.length === 0) {
    delete value[head];
    return;
  }
  const child = value[head];
  if (!isPlainObject(child)) return;
  removePath(child, tail);
  if (Object.keys(child).length === 0) delete value[head];
}

function valueAt(value: Record<string, unknown>, parts: string[]): unknown {
  let current: unknown = value;
  for (const part of parts) {
    if (!isPlainObject(current) || !(part in current)) return undefined;
    current = current[part];
  }
  return current;
}

function setPath(value: Record<string, unknown>, parts: string[], leaf: unknown): void {
  const [head, ...tail] = parts;
  if (!head) return;
  if (tail.length === 0) {
    value[head] = leaf;
    return;
  }
  const child = isPlainObject(value[head]) ? value[head] : {};
  value[head] = child;
  setPath(child, tail, leaf);
}

/**
 * Generated initialization values whose lifetime is tied to a brief field.
 * They give an untouched workspace an exact round trip, but are never merged
 * as `advanced` author overrides.
 */
function derivedDefaultOverrides(
  preserved: Record<string, unknown>,
  opts: ScaffoldOptions,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const keep = (...parts: string[]) => {
    const value = valueAt(preserved, parts);
    if (value !== undefined) setPath(out, parts, value);
  };

  if (opts.projectName === undefined) keep("project", "name");
  if (opts.researchTargetCandidates === undefined) keep("research", "target_candidates");
  if (opts.researchQueryBudget === undefined) keep("research", "query_budget");
  if (opts.fulltextMaxSources === undefined) keep("research", "fulltext", "max_core_sources");
  if (opts.maxScreeningCandidates === undefined) keep("research", "semantic_screen", "max_candidates");
  if (opts.maxEvidenceSources === undefined) keep("research", "semantic_screen", "max_evidence_sources");
  if (opts.improvementMaxRounds === undefined) keep("research", "quality_control", "max_improvement_rounds");
  if (opts.outlineReviewMaxRounds === undefined) keep("research", "outline_review", "max_rounds");
  if (opts.verificationMaxSources === undefined) keep("research", "verification", "max_sources");
  keep("run_limits");
  if (opts.publication?.citationStyle === undefined) keep("publication", "presentation", "citation_style");

  const profileDefault = opts.researchPaperProfile
    ? paperProfile(opts.researchPaperProfile).defaultWorkflowProfile
    : undefined;
  if (opts.researchWorkflowProfile === undefined || opts.researchWorkflowProfile === profileDefault) {
    keep("research", "workflow_profile");
  }
  return out;
}

/**
 * Keep only values the initializer actually chose outside the brief contract.
 *
 * `buildProjectConfigDocument` fills a paper profile's defaults. Those values
 * used to be copied into `advanced`, where they silently overrode an author
 * editing `effort` or `length` later. A default is not a preserved choice:
 * first-class brief fields must remain the source of truth for their dependent
 * limits. Explicit init options that the brief cannot express still survive.
 */
function removeDerivedDefaults(
  preserved: Record<string, unknown>,
  opts: ScaffoldOptions,
): Record<string, unknown> {
  const out = structuredClone(preserved);
  const remove = (...parts: string[]) => removePath(out, parts);

  if (opts.projectName === undefined) remove("project", "name");

  // These are the executable expansion of `effort`, not independent author
  // choices when init supplied no corresponding flag.
  if (opts.researchTargetCandidates === undefined) remove("research", "target_candidates");
  if (opts.researchQueryBudget === undefined) remove("research", "query_budget");
  if (opts.fulltextMaxSources === undefined) remove("research", "fulltext", "max_core_sources");
  if (opts.maxScreeningCandidates === undefined) remove("research", "semantic_screen", "max_candidates");
  if (opts.maxEvidenceSources === undefined) remove("research", "semantic_screen", "max_evidence_sources");
  if (opts.improvementMaxRounds === undefined) remove("research", "quality_control", "max_improvement_rounds");
  if (opts.outlineReviewMaxRounds === undefined) remove("research", "outline_review", "max_rounds");
  if (opts.verificationMaxSources === undefined) remove("research", "verification", "max_sources");

  // Release and corpus gates are selected by the first-class paper profile.
  // There is no separate init option for a partial override, so preserving a
  // profile's generated object would only freeze a default in `advanced`.
  remove("research", "release_gates");
  remove("research", "corpus_gates");

  // A workflow profile equal to the selected paper profile's default is also
  // derived. A genuinely different explicit profile is retained because the
  // brief has no direct field for that advanced scheduling choice.
  const profileDefault = opts.researchPaperProfile
    ? paperProfile(opts.researchPaperProfile).defaultWorkflowProfile
    : undefined;
  if (opts.researchWorkflowProfile === undefined || opts.researchWorkflowProfile === profileDefault) {
    remove("research", "workflow_profile");
  }

  if (opts.publication?.minPages === undefined) remove("publication", "min_pages");
  if (opts.publication?.citationStyle === undefined) remove("publication", "presentation", "citation_style");
  // `budget` is the first-class expression of these ceilings. Retaining the
  // initializer's resolved run_limits in `advanced` would let an old default
  // widen a later `effort: quick` selection even though the brief displays a
  // perfectly valid cap.
  remove("run_limits");
  return out;
}

/**
 * A brief that compiles back to exactly the configuration the init options
 * describe.
 *
 * Asynchronous because proving that requires compiling both sides.
 */
export async function briefFromScaffoldOptions(opts: ScaffoldOptions): Promise<PaperBrief> {
  const base = baseBrief(opts);
  const compiled = compileBrief(base);

  // One class of difference is deliberate rather than preserved. Wherever
  // init set NO ceiling — all three, or just the one it forgot — the effort
  // preset supplies one. That is a tightening worth keeping: an unbounded
  // run is the failure mode this reliability work exists to remove.
  //
  // But it must not be implicit, and it must be complete. Filling only the
  // wholly-absent case left a partially bounded init with a preset value it
  // never stated. Every ceiling that will apply is written into the brief's
  // own `budget:`, so the number in force is in the file the author reads
  // rather than inferred from a preset name.
  const brief = PaperBrief.parse({
    ...base,
    budget: {
      ...base.budget,
      max_recorded_tokens: base.budget.max_recorded_tokens ?? compiled.limits.maxRecordedTokens,
      max_unit_minutes: base.budget.max_unit_minutes ?? compiled.limits.maxUnitMinutes,
      max_active_run_minutes: base.budget.max_active_run_minutes ?? compiled.limits.maxActiveRunMinutes,
    },
  });

  const fromInit = await buildProjectConfigDocument(opts);
  const fromBrief = await buildProjectConfigDocument({
    ...compileBrief(brief).scaffold,
    mode: opts.mode,
    targetDir: opts.targetDir,
  });

  // Differences fall into two distinct classes. Explicit, unmodelled choices
  // remain `advanced`; values the initializer derived from its defaults are
  // recorded as provenance so they can disappear when their controlling brief
  // field changes.
  const preserved = preservationOverrides(fromInit, fromBrief);
  if (!isPlainObject(preserved)) return brief;
  const derivedDefaults = derivedDefaultOverrides(preserved, opts);
  const explicitPreserved = removeDerivedDefaults(preserved, opts);
  return PaperBrief.parse({
    ...brief,
    ...(Object.keys(explicitPreserved).length > 0 ? { advanced: explicitPreserved } : {}),
    ...(Object.keys(derivedDefaults).length > 0
      ? {
        derived_defaults: {
          effort: brief.effort,
          topic: brief.topic,
          ...(brief.paper_profile ? { paper_profile: brief.paper_profile } : {}),
          overrides: derivedDefaults,
        },
      }
      : {}),
  });
}
