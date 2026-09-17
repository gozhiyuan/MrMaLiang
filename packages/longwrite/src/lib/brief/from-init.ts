import { EFFORT_LIMITS, compileBrief } from "./compile.js";
import { PaperBrief } from "./schema.js";
import type { EffortPreset } from "./schema.js";
import { buildProjectConfigDocument, type ScaffoldOptions } from "../scaffold.js";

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

  // `run_limits` is the one key intentionally allowed to appear where init
  // had none; every other key must round-trip exactly.
  const preserved = preservationOverrides(fromInit, fromBrief);
  if (!isPlainObject(preserved)) return brief;
  return PaperBrief.parse({ ...brief, advanced: preserved });
}
