import { describe, expect, it } from "vitest";
import { PaperBrief } from "../src/lib/brief/schema.js";
import { applyAdvancedOverrides, applyDerivedDefaults, compileBrief } from "../src/lib/brief/compile.js";
import { findBudgetViolations } from "../src/lib/brief/budget-guard.js";
import { buildProjectConfigDocument } from "../src/lib/scaffold.js";
import { LongWriteProjectConfig } from "../src/lib/project-config.js";
import { loadMode } from "../src/lib/modes.js";

/**
 * A generated default must never outrank the brief that generated it.
 *
 * `longwrite init` records the settings it derived in `derived_defaults`, so a
 * later edit to the brief is not silently defeated by values the author never
 * typed. They were retained whenever `effort` still matched the effort at
 * init — and effort is not the only input that controls them.
 *
 * So: lower `budget.max_recorded_tokens` from 10,000,000 to 100,000 and change
 * nothing else. Effort is unchanged, the derived run limits are retained, and
 * compilation refuses the brief with "advanced override sets
 * run_limits.max_recorded_tokens to 10,000,000" — naming an override the
 * author never wrote, to reject a budget cut they did.
 *
 * `Budget` states the rule these enforce: "Hard ceilings. A preset may lower
 * these; it may never raise them." A generated default is a preset.
 */

const brief = (over: Partial<PaperBrief> = {}): PaperBrief =>
  PaperBrief.parse({ version: 1, topic: "Long-horizon agent memory", ...over });

/** The configuration a brief actually produces, derived defaults included. */
async function effectiveConfig(value: PaperBrief): Promise<LongWriteProjectConfig> {
  const mode = await loadMode("auto_research_agentic");
  const document = await buildProjectConfigDocument({
    ...compileBrief(value).scaffold, mode, targetDir: "/tmp/derived-defaults",
  });
  return LongWriteProjectConfig.parse(applyAdvancedOverrides(
    applyDerivedDefaults(document, value),
    value.advanced,
  ));
}

/** The raw merged document, for asking whether a ceiling was violated. */
async function mergedDocument(value: PaperBrief): Promise<Record<string, unknown>> {
  const mode = await loadMode("auto_research_agentic");
  const document = await buildProjectConfigDocument({
    ...compileBrief(value).scaffold, mode, targetDir: "/tmp/derived-defaults",
  });
  return applyAdvancedOverrides(applyDerivedDefaults(document, value), value.advanced);
}

/** A brief as `init` would have left it: generous generated limits recorded. */
const initialised = (over: Partial<PaperBrief> = {}): PaperBrief => brief({
  effort: "standard",
  paper_profile: "flagship_long_paper",
  derived_defaults: {
    effort: "standard",
    topic: "Long-horizon agent memory",
    paper_profile: "flagship_long_paper",
    overrides: {
      run_limits: { max_recorded_tokens: 10_000_000, max_unit_minutes: 90 },
      research: { fulltext: { max_core_sources: 40 }, verification: { max_sources: 40 } },
    },
  },
  ...over,
});

describe("R10 — a derived default yields to the brief input that controls it", () => {
  it("lets the author lower a token budget without touching anything else", async () => {
    const edited = initialised({ budget: { max_recorded_tokens: 100_000 } });

    const config = await effectiveConfig(edited);

    expect(config.run_limits?.max_recorded_tokens).toBe(100_000);
  });

  it("does not blame the author for an override they never wrote", async () => {
    const edited = initialised({ budget: { max_recorded_tokens: 100_000 } });

    const violations = findBudgetViolations(edited, await mergedDocument(edited));

    expect(violations).toEqual([]);
  });

  it("lets the author lower a source cap on its own", async () => {
    const edited = initialised({ budget: { max_sources: 6 } });

    const config = await effectiveConfig(edited);

    expect(config.research.fulltext.max_core_sources).toBeLessThanOrEqual(6);
    expect(config.research.verification.max_sources).toBeLessThanOrEqual(6);
    expect(findBudgetViolations(edited, await mergedDocument(edited))).toEqual([]);
  });

  it("lowers every stated ceiling at once when several are edited together", async () => {
    const edited = initialised({
      budget: { max_recorded_tokens: 250_000, max_unit_minutes: 15, max_sources: 9 },
    });

    const config = await effectiveConfig(edited);

    expect(config.run_limits?.max_recorded_tokens).toBe(250_000);
    expect(config.run_limits?.max_unit_minutes).toBe(15);
    expect(config.research.fulltext.max_core_sources).toBeLessThanOrEqual(9);
    expect(findBudgetViolations(edited, await mergedDocument(edited))).toEqual([]);
  });

  it("drops research defaults that a new paper profile should re-derive", async () => {
    // Research defaults were retained on effort alone, so they survived a
    // profile change at the same effort and quietly kept the old profile's
    // retrieval shape.
    const edited = initialised({ paper_profile: "flagship_short_paper" });
    const mode = await loadMode("auto_research_agentic");
    const document = await buildProjectConfigDocument({
      ...compileBrief(edited).scaffold, mode, targetDir: "/tmp/derived-defaults",
    });

    const applied = applyDerivedDefaults(document, edited);

    expect((applied as { research?: { fulltext?: { max_core_sources?: number } } }).research?.fulltext?.max_core_sources)
      .not.toBe(40);
  });

  it("preserves an untouched brief exactly", async () => {
    // The whole point of derived defaults: an unchanged brief must still
    // compile to the configuration init produced.
    const untouched = initialised();

    const config = await effectiveConfig(untouched);

    expect(config.run_limits?.max_recorded_tokens).toBe(10_000_000);
    expect(config.run_limits?.max_unit_minutes).toBe(90);
    expect(config.research.fulltext.max_core_sources).toBe(40);
  });

  it("still refuses a genuine advanced override above a stated ceiling", async () => {
    // The escape hatch stays guarded: this conflict IS the author's, and
    // resolving it silently would pick which of two numbers they did not mean.
    const conflicting = initialised({
      budget: { max_recorded_tokens: 100_000 },
      advanced: { run_limits: { max_recorded_tokens: 9_000_000 } },
    });

    const violations = findBudgetViolations(conflicting, await mergedDocument(conflicting));

    expect(violations.join(" ")).toMatch(/run_limits\.max_recorded_tokens/);
  });
});
