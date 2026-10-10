import fs from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { LongWriteProjectConfig } from "../project-config.js";
import { buildProjectConfigDocument } from "../scaffold.js";
import { loadMode } from "../modes.js";
import { BRIEF_PATH, PaperBrief } from "./schema.js";
import {
  applyAdvancedOverrides,
  applyDerivedDefaults,
  compileBrief,
  findFinalPageConstraintViolations,
  type CompiledBrief,
} from "./compile.js";
import { renderBriefDocument, renderPlanSummary, type EffectiveConfig, type PlanSummary } from "./plan.js";
import { findBudgetViolations } from "./budget-guard.js";
import { describePaperPolicy } from "../paper-policy.js";

/**
 * Brief-driven workspace generation.
 *
 * `project-brief.yaml` is the single canonical, user-editable configuration.
 * `longwrite.yaml`, `malaclaw.yaml` and `project_brief.md` are outputs of it.
 * Regeneration is refused — not silently performed — when a generated file
 * has been edited by hand.
 */

export type BriefSyncResult = {
  brief: PaperBrief;
  compiled: CompiledBrief;
  plan: PlanSummary;
  /** The regenerated bodies, keyed by workspace-relative path. */
  bodies: Record<string, string>;
};

export async function briefPath(workspaceDir: string): Promise<string> {
  return path.join(workspaceDir, BRIEF_PATH);
}

export async function hasBrief(workspaceDir: string): Promise<boolean> {
  return fs.access(path.join(workspaceDir, BRIEF_PATH)).then(() => true, () => false);
}

/** Read and validate the brief, naming the field when it is wrong. */
export async function loadBrief(workspaceDir: string): Promise<PaperBrief> {
  let raw: string;
  try {
    raw = await fs.readFile(path.join(workspaceDir, BRIEF_PATH), "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`No ${BRIEF_PATH} in ${workspaceDir}. Create one with \`longwrite init <dir> --topic "..."\`.`);
    }
    throw error;
  }
  const parsed = PaperBrief.safeParse(parseYaml(raw));
  if (!parsed.success) {
    const detail = parsed.error.issues.slice(0, 8)
      .map((issue) => `  ${issue.path.join(".") || "(root)"}: ${issue.message}`).join("\n");
    throw new Error(`${BRIEF_PATH} is not a valid paper brief:\n${detail}`);
  }
  return parsed.data;
}

export async function writeBrief(workspaceDir: string, brief: PaperBrief): Promise<void> {
  await fs.mkdir(workspaceDir, { recursive: true });
  const header = [
    "# Your paper brief. This file is yours: `maliang sync` never rewrites it.",
    "# longwrite.yaml, malaclaw.yaml and project_brief.md are generated FROM it.",
    "# Only `topic` is required; everything else has a defensible default.",
    "# Preview a change without spending anything:  maliang plan <workspace>",
    "# Check that it is actually runnable:           maliang check <workspace>",
    "",
  ].join("\n");
  await fs.writeFile(path.join(workspaceDir, BRIEF_PATH), `${header}${stringifyYaml(brief)}`, "utf-8");
}

/**
 * Compile the brief into the bodies its derived files should have.
 *
 * Deliberately writes nothing. The caller collects every regenerated body —
 * including the manifest, which is only computable after the configuration
 * exists — and checks them all for conflicts before anything is committed.
 * Writing as we went would leave a workspace half-regenerated whenever a
 * later file turned out to be in conflict.
 */
export async function compileBriefBodies(workspaceDir: string): Promise<BriefSyncResult> {
  const resolved = path.resolve(workspaceDir);
  const brief = await loadBrief(resolved);
  const compiled = compileBrief(brief);

  // Through the SINGLE config builder, so a brief-driven project gets the
  // same paper-profile release gates, corpus gates and figure gates as one
  // scaffolded by hand. Then the advanced overrides, then the real schema:
  // a brief must not be able to produce a configuration the rest of the
  // system would refuse.
  const mode = await loadMode("auto_research_agentic");
  const document = await buildProjectConfigDocument({ ...compiled.scaffold, mode, targetDir: resolved });
  const config = LongWriteProjectConfig.parse(applyAdvancedOverrides(
    applyDerivedDefaults(document, brief),
    brief.advanced,
  ));

  // AFTER the merge, not before: `advanced` reaches run_limits and the source
  // caps directly, so a ceiling the author stated has to be re-checked
  // against what was actually compiled.
  const violations = findBudgetViolations(brief, config as unknown as Record<string, unknown>);
  if (violations.length > 0) {
    throw new Error(`${BRIEF_PATH} contradicts its own budget:\n${violations.map((item) => `  - ${item}`).join("\n")}`);
  }
  const pageViolations = findFinalPageConstraintViolations(config as unknown as Record<string, unknown>);
  if (pageViolations.length > 0) {
    throw new Error(`${BRIEF_PATH} has contradictory publication constraints:\n${pageViolations.map((item) => `  - ${item}`).join("\n")}`);
  }

  // Rendered from the FINAL configuration, so the summary cannot describe a
  // run other than the one that will happen.
  const plan = await renderPlanSummary(resolved, brief, compiled, config as unknown as EffectiveConfig, describePaperPolicy(config));
  return {
    brief,
    compiled,
    plan,
    bodies: {
      "longwrite.yaml": stringifyYaml(config),
      "project_brief.md": renderBriefDocument(brief, compiled),
    },
  };
}
