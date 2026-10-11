import { CLAIM_BINDING_PATH, CLAIM_JUDGED_INPUTS } from "../lib/ops/claim-binding.js";
import { longwriteCommand } from "./base.js";

/** How the claim judge's task is accepted. One definition, used by every
 * compiler path that emits the judge, so the binding cannot exist in one
 * compiled variant and be missing from another.
 *
 * - The section packets reach the judge as skill documents, which are not
 *   materialized into its task; declared as reads, they are, so the binding
 *   covers every input the judgments were made from.
 * - The binding is written by the acceptance validator, after normalization,
 *   inside the task's own input snapshot: an owned effect, not a model output,
 *   and nothing else may produce it. */
export function withClaimJudgeAcceptance(stage: Record<string, unknown>): Record<string, unknown> {
  return {
    ...stage,
    reads: [...new Set([...((stage.reads as string[] | undefined) ?? []), ...CLAIM_JUDGED_INPUTS])],
    owns: [...new Set([...((stage.owns as string[] | undefined) ?? []), CLAIM_BINDING_PATH])],
    validator_commands: [
      ...((stage.validator_commands as Array<Record<string, unknown>> | undefined) ?? []),
      longwriteCommand(["review", "repair-claims", "."]),
      longwriteCommand(["review", "bind-claims", "."]),
    ],
  };
}
