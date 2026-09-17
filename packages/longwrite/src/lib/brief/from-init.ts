import { EFFORT_LIMITS } from "./compile.js";
import { PaperBrief } from "./schema.js";
import type { EffortPreset } from "./schema.js";
import type { ScaffoldOptions } from "../scaffold.js";

/**
 * Derive a starting brief from `longwrite init` flags.
 *
 * The CLI keeps its full flag surface for anyone who wants it, but a new
 * paper workspace is brief-driven from the first commit: the flags become a
 * brief, and the brief is what the configuration is generated from. Without
 * this, a project created with flags would have no canonical source and the
 * first `sync` would have nothing to regenerate from.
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

export function briefFromScaffoldOptions(opts: ScaffoldOptions): PaperBrief {
  const formats = opts.outputFormats && opts.outputFormats.length > 0 ? opts.outputFormats : ["markdown" as const];
  return PaperBrief.parse({
    version: 1,
    topic: opts.topic ?? "TODO: describe the paper you want written.",
    kind: opts.researchPaperKind ?? "survey",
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
    review: { outline_approval: "auto", cadence: opts.reviewCadence ?? "manual" },
    authors: opts.authors ?? [],
  });
}
