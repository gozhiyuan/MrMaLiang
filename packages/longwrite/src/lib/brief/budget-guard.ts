import type { PaperBrief } from "./schema.js";

/**
 * Hard ceilings survive the escape hatch.
 *
 * `advanced:` merges into the compiled configuration AFTER effort resolution,
 * so it reached `run_limits` and the source caps directly. A brief could
 * state `budget.max_recorded_tokens: 100_000` and an override could set
 * `run_limits.max_recorded_tokens: 9_000_000` — ninety times the authorized
 * spend, with the plan summary still quoting the resolved preset because it
 * was rendered from the pre-override limits.
 *
 * A ceiling the author wrote down is the one number in the brief that must
 * not be reinterpretable. So an override that exceeds a STATED ceiling is
 * refused rather than resolved: silently choosing one of two contradictory
 * limits decides for the author which of them they did not mean.
 *
 * An override is still free to raise a limit the author never stated — that
 * is what the escape hatch is for — and the plan summary is now rendered
 * from the final configuration, so the result is visible either way.
 */

type Ceiling = {
  /** What the author wrote in the brief. */
  stated: number | undefined;
  /** Where the compiled configuration carries it. */
  path: readonly string[];
  label: string;
};

function at(config: Record<string, unknown>, path: readonly string[]): unknown {
  let cursor: unknown = config;
  for (const key of path) {
    if (!cursor || typeof cursor !== "object") return undefined;
    cursor = (cursor as Record<string, unknown>)[key];
  }
  return cursor;
}

export function budgetCeilings(brief: PaperBrief): Ceiling[] {
  return [
    { stated: brief.budget.max_recorded_tokens, path: ["run_limits", "max_recorded_tokens"], label: "budget.max_recorded_tokens" },
    { stated: brief.budget.max_unit_minutes, path: ["run_limits", "max_unit_minutes"], label: "budget.max_unit_minutes" },
    { stated: brief.budget.max_active_run_minutes, path: ["run_limits", "max_active_run_minutes"], label: "budget.max_active_run_minutes" },
    { stated: brief.budget.max_sources, path: ["research", "fulltext", "max_core_sources"], label: "budget.max_sources" },
    { stated: brief.budget.max_sources, path: ["research", "semantic_screen", "max_evidence_sources"], label: "budget.max_sources" },
    { stated: brief.budget.max_sources, path: ["research", "verification", "max_sources"], label: "budget.max_sources" },
  ];
}

/** Every stated ceiling the final configuration violates. */
export function findBudgetViolations(
  brief: PaperBrief,
  config: Record<string, unknown>,
): string[] {
  const violations: string[] = [];
  for (const ceiling of budgetCeilings(brief)) {
    if (ceiling.stated === undefined) continue;
    const effective = at(config, ceiling.path);
    if (typeof effective !== "number") continue;
    if (effective > ceiling.stated) {
      violations.push(
        `advanced override sets ${ceiling.path.join(".")} to ${effective.toLocaleString("en-US")}, `
        + `above the ${ceiling.label} of ${ceiling.stated.toLocaleString("en-US")} stated in this brief. `
        + "Raise the budget deliberately, or drop the override — a stated ceiling is not overridable by accident.",
      );
    }
  }
  return violations;
}
