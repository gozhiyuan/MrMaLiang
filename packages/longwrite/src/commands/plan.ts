import path from "node:path";
import type { EffectiveConfig } from "../lib/brief/plan.js";
import { describePaperPolicy } from "../lib/paper-policy.js";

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
  /**
   * Whether the files on disk were shown to be what this brief compiles to.
   *
   * Distinct from "this brief is not a runnable real paper": both belong in
   * `check`, but only this may block `run`. A seed workspace is an explicit
   * offline rehearsal and is deliberately ineligible as a real paper, which
   * says nothing about whether its manifest is current — and `maliang sync`,
   * the remediation the run guard offers, cannot change it.
   *
   * `verified` exists because an empty problem list has two meanings. It is
   * empty when the comparison ran and found nothing wrong, and it is ALSO
   * empty when the comparison never ran — a brief that does not parse has no
   * desired generation to compare against, so no drift can be detected and
   * the previous manifest would have executed unchallenged. Synchronization
   * has to be established, not merely un-contradicted.
   */
  synchronization: {
    /** True only when the comparison completed. */
    verified: boolean;
    problems: string[];
    /** Why no comparison could be made, when `verified` is false. */
    reason?: string;
  };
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
  const synchronization: string[] = [];
  let synchronizationVerified = false;
  let synchronizationReason: string | undefined;

  const [
    { loadBrief, hasBrief, compileBriefBodies },
    { applyAdvancedOverrides, applyDerivedDefaults, compileBrief, findFinalPageConstraintViolations },
    { renderPlanSummary },
    { findBudgetViolations },
    { buildProjectConfigDocument },
    { compileOptionsFor },
    { loadMode },
    { LongWriteProjectConfig, loadProjectConfig },
    { compileModeToManifest, manifestToYaml },
    { auditWorkflowContracts, formatContractFindings },
    { findOwnershipConflicts, findGenerationDrift },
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
      const merged = LongWriteProjectConfig.parse(applyAdvancedOverrides(
        applyDerivedDefaults(document, brief),
        brief.advanced,
      ));
      manifestSource = merged as unknown as Record<string, unknown>;
      for (const item of compiled.unsupported) problems.push(`Not supported as asked: ${item}`);
      // The same post-merge ceiling check `sync` performs, so `check` cannot
      // bless a brief that `sync` will refuse.
      // A stated ceiling the compiled configuration exceeds is a consistency
      // failure, not a matter of taste: it blocks the run as well as the check.
      const budgetViolations = findBudgetViolations(brief, manifestSource);
      problems.push(...budgetViolations);
      synchronization.push(...budgetViolations);
      // Page floors may be inherited from a paper profile while the maximum
      // comes from the brief. Validate the FINAL merged configuration, not
      // just the two values the author happened to type.
      problems.push(...findFinalPageConstraintViolations(manifestSource));
      const summary = await renderPlanSummary(resolved, brief, compiled, merged as unknown as EffectiveConfig, describePaperPolicy(merged));
      for (const item of summary.missingPrerequisites) problems.push(item);
      notes.push(`Brief compiles to paper profile ${compiled.paperProfileId} at effort "${brief.effort}".`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      problems.push(message);
      // No desired generation exists, so nothing can be compared against the
      // manifest on disk. That is a refusal to run, not a silent pass.
      synchronizationReason = `project-brief.yaml could not be compiled, so the generated files could not be compared against it: ${message}`;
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
        const message = `${conflict.message} ${conflict.action}`;
        problems.push(message);
        synchronization.push(message);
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

      // 4. And the artifacts `run` will ACTUALLY execute.
      //
      // Everything above audits a workflow recompiled in memory. `run`
      // executes `malaclaw.yaml` from disk, and nothing compared the two — so
      // an unparseable, deleted or simply unsynced manifest was reported
      // "Ready to run" while describing a configuration that is not the one
      // on disk. The manifest was already compiled here for the topology
      // audit, so this compares the bytes rather than compiling it twice.
      const expected: Partial<Record<string, string>> = {
        "malaclaw.yaml": manifestToYaml(manifest as Record<string, unknown>),
      };
      const briefDriven = await hasBrief(resolved);
      let generationFailure: string | undefined;
      if (briefDriven) {
        try {
          const { bodies } = await compileBriefBodies(resolved);
          Object.assign(expected, bodies);
        } catch (error) {
          // NOT swallowed. `longwrite.yaml` generation can fail on its own —
          // contradictory merged publication constraints, for instance — while
          // the brief still parses and the workflow still compiles. Comparing
          // only the manifest then found no drift, because those settings do
          // not change the manifest, and called that a verified match while
          // the configuration on disk was still the previous one.
          generationFailure = error instanceof Error ? error.message : String(error);
        }
      }

      const drift = await findGenerationDrift(resolved, expected);
      for (const item of drift) {
        const message = `${item.message} ${item.action}`;
        problems.push(message);
        synchronization.push(message);
      }

      // Verified means the WHOLE set was generated and compared. A subset that
      // happens to match is not evidence about the files it left out.
      const required = briefDriven
        ? ["malaclaw.yaml", "longwrite.yaml", "project_brief.md"]
        : ["malaclaw.yaml"];
      const ungenerated = required.filter((file) => expected[file] === undefined);
      if (ungenerated.length > 0) {
        synchronizationReason ??=
          `${ungenerated.join(", ")} could not be generated from project-brief.yaml, so `
          + `${ungenerated.length === 1 ? "it was" : "they were"} never compared against the files on disk`
          + `${generationFailure === undefined ? "" : `: ${generationFailure}`}`;
      } else {
        synchronizationVerified = true;
        if (drift.length === 0) {
          notes.push("The generated configuration and manifest on disk match this brief.");
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      problems.push(`Workflow could not be compiled: ${message}`);
      synchronizationReason ??= `the workflow could not be compiled, so the manifest on disk could not be compared against it: ${message}`;
    }
  }

  synchronizationReason ??= synchronizationVerified
    ? undefined
    : "the generated configuration and manifest could not be compared against project-brief.yaml";
  return {
    ok: problems.length === 0, problems, notes,
    synchronization: {
      verified: synchronizationVerified,
      problems: synchronization,
      ...(synchronizationVerified ? {} : { reason: synchronizationReason }),
    },
  };
}

export async function runCheck(workspaceDir: string): Promise<void> {
  const result = await checkWorkspace(workspaceDir);
  console.log("# Configuration check (no network, no spend)\n");
  for (const note of result.notes) console.log(`  ok   ${note}`);
  for (const problem of result.problems) console.log(`  FAIL ${problem}`);
  console.log(result.ok ? "\nReady to run." : "\nNot ready. Fix the items above and re-run `maliang check <workspace>`.");
  if (!result.ok) process.exitCode = 1;
}
