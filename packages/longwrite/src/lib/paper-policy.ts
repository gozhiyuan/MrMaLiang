import crypto from "node:crypto";
import type { LongWriteProjectConfig } from "./project-config.js";
import { paperProfile } from "./paper-profiles.js";
import { canonicalJson } from "./registry/canonical.js";

export const PAPER_POLICY_VERSION = 1;
export type PolicyRequirement = { path: string; value: unknown; class: "acceptance" };
export type PaperPolicy = {
  version: 1;
  profile: string;
  fingerprint: string;
  integrity: string[];
  requirements: PolicyRequirement[];
  guidance: string[];
  risks: string[];
};

/** Inventory the EFFECTIVE configuration, after all overrides. This is a
 * report, not a second evaluator or permission to bypass a release gate.
 * Compound gates may contain both integrity and policy checks; classification
 * is deliberately at requirement level, not guessed from a gate's name. */
export function describePaperPolicy(config: LongWriteProjectConfig): PaperPolicy {
  const research = config.research;
  const profile = paperProfile(research.paper_profile);
  const requirements: PolicyRequirement[] = [];
  const add = (prefix: string, values: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(values)) {
      if (value !== undefined) requirements.push({ path: `${prefix}.${key}`, value, class: "acceptance" });
    }
  };
  add("research.release_gates", research.release_gates);
  add("research.corpus_gates", research.corpus_gates);
  add("research.source_policy", research.source_policy);
  const { max_improvement_rounds: _roundLimit, ...editorialThresholds } = research.quality_control;
  add("research.quality_control", editorialThresholds);
  add("publication", { min_pages: config.publication.min_pages, page_limit: config.publication.page_limit,
    required_sections: config.publication.required_sections });
  add("figures.quality_gates", config.figures.quality_gates);
  const guidance = [
    "Choose organization, comparison dimensions and additional research actions to answer the question, rather than to fill quotas.",
    "An exact excerpt and locator establish traceability, not semantic entailment; claim support still requires independent judgment.",
  ];
  if (profile.literatureQualityMode === "advisory") {
    guidance.push("Composite literature-quality scores are advisory. Recency, venue mix and citation density have no universal minimum; any explicit configured thresholds remain requirements.");
    guidance.push("Survey taxonomy, two method-family chapters and a five-source comparison matrix are suggestions. Nonempty evidence-addressable sections and stable chapter/outline joins remain required.");
  } else {
    guidance.push("This flagship policy retains its configured editorial thresholds and the composite literature-quality gate. Changing policy requires a deliberate configuration change, not a repair shortcut.");
  }
  const risks: string[] = [];
  if (research.corpus_gates.min_candidates > research.target_candidates) {
    risks.push(`Initial retrieval targets ${research.target_candidates} candidates but the corpus requires ${research.corpus_gates.min_candidates}; bounded expansion or a deliberate scope/budget decision may be needed.`);
  }
  if (research.release_gates.min_cited_sources > research.semantic_screen.max_evidence_sources) {
    risks.push(`Release requires ${research.release_gates.min_cited_sources} cited sources but one evidence pass admits at most ${research.semantic_screen.max_evidence_sources}; inspect coverage and bounded acquisition before approving the run.`);
  }
  // No impossibility claim: caps here are per operation and accepted evidence
  // can carry forward. These warnings must not pre-empt legitimate recovery.
  const effective = { version: PAPER_POLICY_VERSION,
    resolved_policy: { literature_quality: profile.literatureQualityMode ?? "required",
      survey_structure: profile.surveyStructureMode ?? "required", requires_codebase: profile.requiresCodebase },
    research, publication: config.publication,
    figures: config.figures, writing: config.writing, review: config.review, run_limits: config.run_limits };
  return {
    version: 1, profile: research.paper_profile,
    fingerprint: crypto.createHash("sha256").update(canonicalJson(effective)).digest("hex"),
    integrity: [
      "Declared task effects, transactional commit and durable approvals are enforced by MalaClaw.",
      "Source identity, exact evidence locators and citation consistency must validate.",
      "Empirical claims require audited experiment provenance; fixture evidence never silently replaces live evidence.",
      "Required release artifacts and their build/provenance checks must pass.",
    ], requirements, guidance, risks,
  };
}
