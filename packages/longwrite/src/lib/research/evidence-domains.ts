/**
 * Domain extensions for evidence claims.
 *
 * The generic core of a claim is the same in every discipline: which source,
 * what it supports, the exact excerpt that supports it, where that excerpt
 * lives, what the source admits it cannot show, and which axes it can be
 * compared on. Everything beyond that is a discipline's own question.
 *
 * This registry exists because those two things had been collapsed. Every
 * A/B claim, on every topic, was required to carry `later_use`,
 * `cross_task_transfer`, or `meta_improvement` — self-improving-systems
 * metadata. A survey of, say, clinical triage protocols had no honest value
 * to put there, so the only ways past the gate were to invent one or to make
 * the schema permissive for everybody. Neither is acceptable: the first
 * fabricates, the second removes a real check from the project that needed it.
 *
 * So: the core is universal and strict, and specialization is an explicit,
 * versioned, opt-in choice recorded in the project's configuration.
 */

export const EVIDENCE_DOMAIN_IDS = ["generic", "system_improvement"] as const;
export type EvidenceDomainId = typeof EVIDENCE_DOMAIN_IDS[number];

/** Only the fields a domain may reason about; keep this narrow on purpose. */
export type DomainClaimView = {
  later_use?: string;
  cross_task_transfer?: string;
  meta_improvement?: string;
};

export type EvidenceDomain = {
  id: EvidenceDomainId;
  /** Bumped when a domain's required fields change, so a record can say which
   *  contract certified it rather than being silently re-judged by a new one. */
  version: number;
  title: string;
  /** Extra instruction paragraphs appended to the extraction stage. */
  instructions: string[];
  /**
   * Why this claim cannot be accepted at this depth under this domain, or
   * undefined. Only ever ADDS requirements to the generic core; a domain can
   * never waive a check the core makes.
   */
  claimRejection(claim: DomainClaimView, depth: "A" | "B" | "C"): string | undefined;
};

const generic: EvidenceDomain = {
  id: "generic",
  version: 1,
  title: "Generic scholarly evidence",
  instructions: [],
  claimRejection: () => undefined,
};

/**
 * For surveys whose subject really is self-modifying or self-improving
 * systems. Here an omitted status usually means the extractor skipped the
 * system-card fields, not that the source lacks any evaluable mechanism —
 * which would itself be recorded as not_reported/not_applicable.
 */
const systemImprovement: EvidenceDomain = {
  id: "system_improvement",
  version: 1,
  title: "Self-improving and self-modifying systems",
  instructions: [
    "For each claim, additionally record modified_object, proposer_or_improver, evaluation_mechanism, persistence_scope, later_use, cross_task_transfer, meta_improvement, human_oversight, sandbox_rollback_provenance, and benchmarks where the full text supports them. Set later_use/cross_task_transfer/meta_improvement to not_reported only after checking the full text for that information, never merely because this excerpt omitted it. At least one of later_use, cross_task_transfer, or meta_improvement is REQUIRED on every A/B-depth claim — leaving all three unset at that depth is not acceptable. Use not_applicable when the source is not itself a self-modifying or self-improving system, so the field genuinely does not apply; use not_reported only when the source is such a system and its full text simply does not state that status.",
  ],
  claimRejection(claim, depth) {
    if (depth === "C") return undefined;
    if (claim.later_use === undefined && claim.cross_task_transfer === undefined && claim.meta_improvement === undefined) {
      return "an A/B-depth claim with no later_use/cross_task_transfer/meta_improvement status; every claim must record at least one system-improvement status field, using not_reported only after inspecting the full text";
    }
    return undefined;
  },
};

const DOMAINS: Record<EvidenceDomainId, EvidenceDomain> = {
  generic,
  system_improvement: systemImprovement,
};

/** `generic` is the default because an unrelated discipline must not inherit
 *  another one's required fields. Projects that need the strict self-
 *  improvement contract select it explicitly in longwrite.yaml. */
export function evidenceDomain(id: EvidenceDomainId | undefined): EvidenceDomain {
  return DOMAINS[id ?? "generic"] ?? generic;
}
