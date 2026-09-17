import path from "node:path";
import type { EffectiveConfig } from "../lib/brief/plan.js";

/**
 * Two read-only commands that never spend anything.
 *
 * `plan` answers "what am I about to approve?" in plain language.
 * `check` answers "is this configuration actually runnable?" — configuration,
 * workflow topology and local prerequisites, with no network access at all.
 *
 * Neither contacts a provider. A probe that did would have to disclose the
 * access and the cost, and neither of these is worth that.
 */

export async function runPlan(workspaceDir: string): Promise<void> {
  const resolved = path.resolve(workspaceDir);
  const { compileBriefBodies } = await import("../lib/brief/sync.js");
  // Through the same path `sync` takes, so the preview is the compiled
  // configuration rather than a second rendering of the brief's intent.
  const { plan: summary } = await compileBriefBodies(resolved);
  process.stdout.write(`${summary.lines.join("\n")}\n`);
  // A missing local prerequisite is a real blocker, and a caller scripting
  // this should be able to tell without parsing prose.
  if (summary.missingPrerequisites.length > 0) process.exitCode = 1;
}

export type CheckResult = {
  ok: boolean;
  problems: string[];
  notes: string[];
};

/**
 * Validate configuration, topology and local prerequisites without spending.
 *
 * The three checks are separate on purpose: a brief that does not parse, a
 * workflow whose stages do not declare their dependencies, and a missing
 * local file are three different problems with three different fixes, and
 * collapsing them into "invalid project" is what sends people guessing.
 */
export async function checkWorkspace(workspaceDir: string): Promise<CheckResult> {
  const resolved = path.resolve(workspaceDir);
  const problems: string[] = [];
  const notes: string[] = [];

  const [
    { loadBrief, hasBrief, compileBriefBodies },
    { applyAdvancedOverrides, compileBrief },
    { renderPlanSummary },
    { findBudgetViolations },
    { buildProjectConfigDocument },
    { compileOptionsFor },
    { loadMode },
    { LongWriteProjectConfig, loadProjectConfig },
    { compileModeToManifest },
    { auditWorkflowContracts, formatContractFindings },
    { findOwnershipConflicts },
  ] = await Promise.all([
    import("../lib/brief/sync.js"),
    import("../lib/brief/compile.js"),
    import("../lib/brief/plan.js"),
    import("../lib/brief/budget-guard.js"),
    import("../lib/scaffold.js"),
    import("../lib/sync.js"),
    import("../lib/modes.js"),
    import("../lib/project-config.js"),
    import("../lib/compiler.js"),
    import("../lib/validation/contract-audit.js"),
    import("../lib/brief/ownership.js"),
  ]);

  // 1. Configuration.
  let manifestSource: Record<string, unknown> | undefined;
  if (await hasBrief(resolved)) {
    try {
      const brief = await loadBrief(resolved);
      const compiled = compileBrief(brief);
      const mode = await loadMode("auto_research_agentic");
      // The advanced overrides are applied here exactly as `sync` applies
      // them. Validating the pre-override document would let `check` pass a
      // configuration that `sync` then refuses — the worst possible split,
      // because the free command would bless what the real one rejects.
      const document = await buildProjectConfigDocument({ ...compiled.scaffold, mode, targetDir: resolved });
      const merged = LongWriteProjectConfig.parse(applyAdvancedOverrides(document, brief.advanced));
      manifestSource = merged as unknown as Record<string, unknown>;
      for (const item of compiled.unsupported) problems.push(`Not supported as asked: ${item}`);
      // The same post-merge ceiling check `sync` performs, so `check` cannot
      // bless a brief that `sync` will refuse.
      problems.push(...findBudgetViolations(brief, manifestSource));
      const summary = await renderPlanSummary(resolved, brief, compiled, merged as unknown as EffectiveConfig);
      for (const item of summary.missingPrerequisites) problems.push(item);
      notes.push(`Brief compiles to paper profile ${compiled.paperProfileId} at effort "${brief.effort}".`);
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error));
    }
  } else {
    try {
      manifestSource = await loadProjectConfig(resolved) as unknown as Record<string, unknown>;
      notes.push("No project-brief.yaml; validating longwrite.yaml directly.");
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error));
    }
  }

  // 2. Ownership. A generated file edited by hand is a real problem: the next
  //    sync either discards the edit or refuses, and both surprise someone.
  //    A file that already matches what regeneration produces is not an edit,
  //    so this compares against the bodies the brief actually compiles to.
  if (await hasBrief(resolved)) {
    try {
      const { bodies } = await compileBriefBodies(resolved);
      for (const conflict of await findOwnershipConflicts(resolved, bodies)) {
        problems.push(`${conflict.message} ${conflict.action}`);
      }
    } catch {
      // The brief already failed to compile above; that problem is reported
      // once, and re-reporting it as an ownership failure would mislead.
    }
  }

  // 3. Topology, of the workflow THIS project will actually run — not of a
  //    default one. An audit of a workflow nobody will execute is a
  //    reassurance that does not apply.
  if (manifestSource) {
    try {
      const config = manifestSource as unknown as Parameters<typeof compileOptionsFor>[0];
      const mode = await loadMode(config.project.mode);
      const manifest = compileModeToManifest(mode, await compileOptionsFor(config)) as { workflow?: Record<string, unknown> };
      const findings = auditWorkflowContracts(manifest.workflow ?? {});
      if (findings.length > 0) problems.push(`Workflow dependency problems:\n${formatContractFindings(findings)}`);
      else notes.push("Every declared workflow dependency has a producer.");
    } catch (error) {
      problems.push(`Workflow could not be compiled: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return { ok: problems.length === 0, problems, notes };
}

export async function runCheck(workspaceDir: string): Promise<void> {
  const result = await checkWorkspace(workspaceDir);
  console.log("# Configuration check (no network, no spend)\n");
  for (const note of result.notes) console.log(`  ok   ${note}`);
  for (const problem of result.problems) console.log(`  FAIL ${problem}`);
  console.log(result.ok ? "\nReady to run." : "\nNot ready. Fix the items above and re-run `maliang check <workspace>`.");
  if (!result.ok) process.exitCode = 1;
}
