import fs from "node:fs/promises";
import path from "node:path";

export type LifecyclePhase = "experiment" | "handoff" | "writing";
export type LifecycleStatus = "not_applicable" | "ready" | "running" | "awaiting_approval" | "completed" | "blocked";
export type LifecycleState = {
  version: 1;
  updated_at: string;
  phases: Record<LifecyclePhase, { status: LifecycleStatus; updated_at: string; detail?: string }>;
  events: Array<{ at: string; phase: LifecyclePhase; status: LifecycleStatus; detail?: string }>;
};

function statePath(workspace: string): string { return path.join(workspace, "runs", "lifecycle-state.json"); }
function now(): string { return new Date().toISOString(); }

export async function initializeLifecycle(workspace: string, components: { writing?: unknown; experiment?: unknown }, handoffMode: "none" | "run_then_import" | "import_existing"): Promise<void> {
  const time = now();
  const phases: LifecycleState["phases"] = {
    experiment: { status: components.experiment ? "ready" : "not_applicable", updated_at: time },
    handoff: { status: handoffMode === "none" ? "not_applicable" : handoffMode === "import_existing" ? "ready" : "not_applicable", updated_at: time },
    writing: { status: components.writing ? "ready" : "not_applicable", updated_at: time },
  };
  const state: LifecycleState = { version: 1, updated_at: time, phases, events: [] };
  await fs.mkdir(path.dirname(statePath(workspace)), { recursive: true });
  await fs.writeFile(statePath(workspace), `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
}

export async function readLifecycle(workspace: string): Promise<LifecycleState> {
  return JSON.parse(await fs.readFile(statePath(workspace), "utf8")) as LifecycleState;
}

/**
 * The engine's own record of how a flow ended.
 *
 * Read, never written: flow state belongs to MalaClaw, and a second view of
 * it that MrMaLiang maintained would be a second thing to keep in step. This
 * is the canonical answer to "what actually happened", which the public
 * lifecycle was inferring from a process exit code that cannot carry it.
 *
 * `undefined` means the question could not be answered — no state, or state
 * that will not parse. That is deliberately distinct from any real status, so
 * the caller can refuse to claim completion rather than defaulting to it.
 */
export async function readEngineFlowStatus(componentWorkspace: string): Promise<string | undefined> {
  try {
    const raw = await fs.readFile(
      path.join(componentWorkspace, ".malaclaw", "flow", "state.json"), "utf8");
    const status = (JSON.parse(raw) as { status?: unknown }).status;
    return typeof status === "string" ? status : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Map an engine status onto the public lifecycle, explicitly.
 *
 * MalaClaw exits nonzero only for `failed`, so a normal return covers a
 * completed run, a run paused at an approval gate, an operator pause, a
 * blocker and a cancellation alike. Treating "returned" as "completed"
 * reported a manuscript that was still waiting on a human as finished, and
 * fed that into release readiness.
 *
 * Only `completed` maps to `completed`. Everything else names what it is —
 * and an approval pause maps to `awaiting_approval` rather than an error,
 * because pausing for a person is the system working, not failing.
 */
export function engineLifecycleStatus(
  engineStatus: string | undefined,
): { status: LifecycleStatus; detail: string } {
  switch (engineStatus) {
    case "completed":
      return { status: "completed", detail: "the engine reports flow status completed" };
    case "paused_for_approval":
      return { status: "awaiting_approval", detail: "the engine reports flow status paused_for_approval; approve the pending gate to continue" };
    case "paused_by_operator":
      return { status: "awaiting_approval", detail: "the engine reports flow status paused_by_operator; resume the flow to continue" };
    case "paused_blocker":
      return { status: "blocked", detail: "the engine reports flow status paused_blocker; clear the blocker to continue" };
    case "cancelled":
      return { status: "blocked", detail: "the engine reports flow status cancelled; the interrupted unit remains pending" };
    case "failed":
      return { status: "blocked", detail: "the engine reports flow status failed" };
    case "running":
    case "idle":
      // The command returned while the engine believes work is in flight —
      // an orphaned scheduler. Not completion, whatever the exit code said.
      return { status: "blocked", detail: `the command returned while the engine reports flow status ${engineStatus}; inspect the flow for an orphaned scheduler` };
    default:
      return {
        status: "blocked",
        detail: engineStatus === undefined
          ? "the engine flow status could not be read, so this phase cannot be reported as complete"
          : `the engine reports an unrecognized flow status ${engineStatus}`,
      };
  }
}

export async function markLifecycle(workspace: string, phase: LifecyclePhase, status: LifecycleStatus, detail?: string): Promise<void> {
  const state = await readLifecycle(workspace);
  const time = now();
  state.updated_at = time;
  state.phases[phase] = { status, updated_at: time, ...(detail ? { detail } : {}) };
  state.events.push({ at: time, phase, status, ...(detail ? { detail } : {}) });
  await fs.writeFile(statePath(workspace), `${JSON.stringify(state, null, 2)}\n`, "utf8");
}
