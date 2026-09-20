/**
 * Bumped when deterministic evaluator arithmetic changes.  This must remain
 * dependency-free: corpus gates are used by corpus evaluators, while the
 * evaluator registry imports those evaluators.  Keeping the version in the
 * registry index created a runtime import cycle when final validation loaded
 * the manuscript page-count evaluator.
 */
export const EVALUATOR_VERSION = "1";
