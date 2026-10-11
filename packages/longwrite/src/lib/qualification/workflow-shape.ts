import { createHash } from "node:crypto";

/** The executable shape of a compiled workflow, without per-paper text.
 *
 * Two workspaces synced from the same candidate brief differ only in their
 * topic, project id and paths. Their stage graph, guards, loop bounds and run
 * limits must be identical, and this digest is how qualification proves the
 * workflow it records is the one that ran. */
type Stage = Record<string, unknown>;

function shapeOf(stage: Stage): Record<string, unknown> {
  const args = ((stage.command as { args?: string[] } | undefined)?.args ?? [])
    .filter((arg) => !arg.includes("/") && !arg.includes("\\") && arg !== ".");
  return {
    id: stage.id, type: stage.type ?? null, kind: stage.kind ?? null, runtime: stage.runtime ?? null,
    when: stage.when ?? null, max_rounds: stage.max_rounds ?? null, stop_when: stage.stop_when ?? null,
    foreach: stage.foreach ?? null, requires_human_approval: stage.requires_human_approval ?? false,
    enabled: stage.enabled ?? null, operation: args.slice(0, 3),
    ...(Array.isArray(stage.stages) ? { stages: (stage.stages as Stage[]).map(shapeOf) } : {}),
    ...(Array.isArray(stage.steps) ? { steps: (stage.steps as Stage[]).map(shapeOf) } : {}),
  };
}

export function workflowShape(manifest: { workflow?: Record<string, unknown> }): Record<string, unknown> {
  const workflow = manifest.workflow ?? {};
  return { run_limits: workflow.run_limits ?? null, stages: ((workflow.stages as Stage[] | undefined) ?? []).map(shapeOf) };
}

export function workflowShapeDigest(manifest: { workflow?: Record<string, unknown> }): string {
  const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
    : value && typeof value === "object"
      ? Object.fromEntries(Object.keys(value as object).sort().map((k) => [k, canonical((value as Record<string, unknown>)[k])]))
      : value;
  return createHash("sha256").update(JSON.stringify(canonical(workflowShape(manifest)))).digest("hex");
}

/** Every loop bound and run limit, for checking against approved ceilings. */
export function workflowBounds(manifest: { workflow?: Record<string, unknown> }): {
  loops: Array<{ id: string; max_rounds: number }>; run_limits: Record<string, unknown>;
} {
  const loops: Array<{ id: string; max_rounds: number }> = [];
  const walk = (stages: Stage[]) => {
    for (const stage of stages) {
      if (typeof stage.max_rounds === "number") loops.push({ id: String(stage.id), max_rounds: stage.max_rounds });
      if (Array.isArray(stage.stages)) walk(stage.stages as Stage[]);
    }
  };
  walk(((manifest.workflow?.stages as Stage[] | undefined) ?? []));
  return { loops, run_limits: (manifest.workflow?.run_limits as Record<string, unknown> | undefined) ?? {} };
}
