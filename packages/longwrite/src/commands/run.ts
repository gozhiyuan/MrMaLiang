import path from "node:path";
import { runMalaClaw } from "../lib/malaclaw.js";
import { writeRunProvenance } from "../lib/ops/workspace-lifecycle.js";
import { loadWorkspaceEnv } from "../lib/workspace-env.js";

export type RunCommandOptions = {
  runtime?: string;
  /** Rehearse model/API/remote stages with deterministic MalaClaw fixtures
   * while still executing script stages against their real task boundaries. */
  simulate?: boolean;
  reset?: boolean;
  skipValidate?: boolean;
  /** Launch even though the generated artifacts differ from the brief. */
  allowUnsynchronized?: boolean;
};

/**
 * Refuse to start work that is not the work the brief describes.
 *
 * `run` executes `malaclaw.yaml` from disk. Nothing compared that file to the
 * brief, so editing the brief and running without syncing executed the
 * PREVIOUS configuration while the author believed the edit was in force.
 * With budgets in the brief that is not cosmetic: a ceiling lowered from ten
 * million to a hundred thousand, unsynced, launches the ten-million run.
 *
 * Deliberately a refusal and not a silent regeneration. Regenerating here
 * would overwrite a hand edit someone may have meant to keep, and it would
 * change the pinned contract of a run already in progress. The author is told
 * exactly which file disagrees and which command reconciles it.
 */
export async function assertWorkspaceSynchronized(workspaceDir: string): Promise<void> {
  const resolved = path.resolve(workspaceDir);
  const { hasBrief } = await import("../lib/brief/sync.js");
  // A workspace with no brief has no desired generation to compare against;
  // its `longwrite.yaml` IS the source of truth.
  if (!await hasBrief(resolved)) return;

  const { checkWorkspace } = await import("./plan.js");
  const result = await checkWorkspace(resolved);
  // Only the synchronization findings, NOT every reason `check` would refuse.
  //
  // `check` also answers "is this a runnable real paper?", and a seed
  // workspace is deliberately not one — it is an explicit offline rehearsal of
  // the control plane, and `init` prints its dry-run command as the next step.
  // Blocking on that verdict made the supported offline workflow fail with a
  // "run sync" remediation that could never resolve it. Eligibility is the
  // caller's decision and stays visible in `check`; what `run` must not do is
  // execute a configuration that is not the one this brief compiles to.
  const { verified, problems, reason } = result.synchronization;
  // Positive establishment, not an absent complaint. An empty problem list is
  // also what a brief that fails to parse produces: nothing could be compared,
  // so nothing disagreed, and the PREVIOUS manifest — still valid, still
  // runnable — would have executed as though it had been checked.
  if (verified && problems.length === 0) return;
  const detail = verified
    ? problems.map((item) => `  - ${item}`).join("\n")
    : `  - ${reason ?? "the generated files could not be compared against project-brief.yaml"}`;
  throw new Error(
    `This workspace is not confirmed to be synchronized with project-brief.yaml:\n${detail}\n`
    + "Fix project-brief.yaml if it is invalid, then run `maliang sync <workspace>` to regenerate the "
    + "configuration and manifest, and `maliang check <workspace>` to confirm.",
  );
}

export async function runWorkflow(workspaceDir: string, opts: RunCommandOptions): Promise<void> {
  const resolved = path.resolve(workspaceDir);
  await loadWorkspaceEnv(resolved);
  // Before anything is spent, and before MalaClaw is started at all.
  if (opts.allowUnsynchronized !== true) await assertWorkspaceSynchronized(resolved);
  if (!opts.skipValidate) {
    console.log(`Validating MalaClaw workflow in ${resolved}`);
    await runMalaClaw(resolved, ["validate"], { stream: true });
  }

  const args = ["flow", "run"];
  if (opts.runtime) args.push("--runtime", opts.runtime);
  if (opts.simulate) args.push("--simulate");
  if (opts.reset) args.push("--reset");
  console.log(`Running LongWrite workflow in ${resolved}`);
  await runMalaClaw(resolved, args, { stream: true });
  try {
    const provenance = await writeRunProvenance(resolved, { runtime: opts.runtime });
    console.log(`Recorded run provenance: ${provenance}`);
  } catch (error) {
    // Keep the low-level delegate usable in an external MalaClaw fixture.
    // A real initialized LongWrite workspace has both config files, so any
    // provenance issue there remains visible rather than being swallowed.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    console.warn("Skipped run provenance: workspace does not contain both LongWrite config files.");
  }
}
