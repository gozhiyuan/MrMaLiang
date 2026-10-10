import { CapacityInfeasible, ReservationViolation } from "./research/reservation.js";
import { FulltextCheckpointInvalid } from "./research/fulltext-selection.js";

/** Versioned wire adapter, not a runtime or a retry engine. Old runtimes still
 * see the human error; supporting MalaClaw builds consume this opt-in line.
 * Keep emission at the CLI boundary, never as an undeclared artifact write.
 */
export function scriptFailureLine(error: unknown): string | undefined {
  if (error instanceof FulltextCheckpointInvalid) return "MALACLAW_FAILURE_V1 " + JSON.stringify({
    version: 1, code: "fulltext_checkpoint_invalid", failure_class: "deterministic_contract",
    message: error.message.slice(0, 2_000),
    remediation: "Replan changed selection inputs or recover the named source receipt and byte revision. Do not repeat unchanged acquisition or weaken evidence gates.",
    retryable: false,
  });
  if (!(error instanceof CapacityInfeasible) && !(error instanceof ReservationViolation)) return undefined;
  const capacity = error instanceof CapacityInfeasible;
  return "MALACLAW_FAILURE_V1 " + JSON.stringify({
    version: 1,
    code: capacity ? "selection_capacity_infeasible" : "selection_reservation_violation",
    failure_class: capacity ? "operator_state" : "deterministic_contract",
    message: error.message.slice(0, 2_000),
    remediation: capacity
      ? "Explicitly narrow the reserved targets or revise the configured capacity; do not automatically raise limits."
      : "Repair the selection plan or its source inputs. Reserved targets must be selected or explicitly excluded before acquisition; repeating unchanged inputs cannot fix this failure.",
    retryable: false,
  });
}
