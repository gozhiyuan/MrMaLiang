import { operationKey } from "./operation-contracts.js";

/** Commit the selection in a separate ordinary unit before provider dispatch.
 * Applies to initial, recovery and quality-loop acquisition operations alike.
 * Existing acquisition IDs remain stable; no detached scheduler is introduced. */
export function withFulltextCheckpoints(workflow: Record<string, unknown>): Record<string, unknown> {
  const expand = (units: unknown[], insideSteps = false): Record<string, unknown>[] => units.flatMap(value => {
    const unit = value as Record<string, unknown>;
    if (Array.isArray(unit.stages)) return [{ ...unit, stages: expand(unit.stages) }];
    if (Array.isArray(unit.steps)) return [{ ...unit, steps: expand(unit.steps, true) }];
    if (operationKey(unit.command) !== "research fulltext") return [unit];
    const command = unit.command as { cmd: string; args: string[] };
    const planArgs = command.args.filter(arg => arg !== "--refresh" && arg !== "--require-selection-plan");
    const at = planArgs.indexOf("fulltext");
    if (at < 0) throw new Error("Fulltext acquisition command has no operation token");
    planArgs[at] = "fulltext-plan";
    const control = Object.fromEntries(["owner", "when", "phase", "enabled", "skippable", "disabled_reason", "timeout_minutes", "max_attempts"]
      .filter(key => unit[key] !== undefined).map(key => [key, unit[key]]));
    const planning = { ...control, id: `${unit.id}_selection_plan`, runtime: "script",
      instructions: ["Validate and commit the revision-bound full-text selection before any provider acquisition."],
      command: { ...command, args: planArgs }, outputs: ["fulltext/selection-plan.json", "fulltext/acquisition-items.json"],
      validators: ["required_output_exists", "json_parseable"],
    };
    // The IR does not allow nested foreach stages inside item steps. Keep its
    // existing bounded batch behavior there, still requiring committed planning.
    if (insideSteps) return [planning, { ...unit, command: { ...command,
      args: [...command.args.filter(arg => arg !== "--require-selection-plan"), "--require-selection-plan"] } }];
    const prefix = command.args.slice(0, at);
    const itemStep = { ...control, id: "acquire", runtime: "script",
      instructions: ["Acquire only this committed source item. Write its receipt and bodies; never mutate the shared manifest or target ledger."],
      command: { ...command, args: [...prefix, "fulltext-item", ".", "{{item.id}}",
        ...(command.args.includes("--refresh") ? ["--refresh"] : [])] },
      outputs: ["fulltext/items/{{item.id}}.json"], validators: ["required_output_exists", "json_parseable"],
    };
    const fanoutControl = Object.fromEntries(["phase", "when", "enabled", "skippable", "disabled_reason"]
      .filter(key => unit[key] !== undefined).map(key => [key, unit[key]]));
    const { reads, owns, writes, inputs, optional_inputs, kind, ...finalizer } = unit;
    return [planning, { ...fanoutControl, type: "foreach", id: `${unit.id}_sources`,
      foreach: "fulltext/acquisition-items.items", max_parallel: 1, steps: [itemStep] },
    { ...finalizer, instructions: ["Validate every accepted source receipt and byte revision, then publish the full-text manifest and settle reservations."],
      command: { ...command, args: [...prefix, "fulltext-finalize", "."] } }];
  });
  return { ...workflow, stages: expand(workflow.stages as unknown[]) };
}
