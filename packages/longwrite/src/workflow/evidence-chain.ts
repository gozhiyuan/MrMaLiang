import { agentStage, scriptStage } from "malaclaw/sdk";
import { longwriteCommand, type StageRecord } from "./base.js";

/**
 * One declaration of the evidence chain's artifact contracts.
 *
 * The same extract → certify → finalize chain runs on three paths: initial
 * collection, corpus recovery, and the manuscript-quality loop. They were
 * three hand-copied stage lists, and they had already drifted — the recovery
 * copy read `evidence/comparison-dimensions.json` in its instructions without
 * declaring it as an input, and each copy named the finalization outputs
 * separately, so a change to one silently left the others behind.
 *
 * Everything here is derived from a single set of path constants and a single
 * set of stage factories. Scope-specific prose stays a parameter; the contract
 * does not.
 */

export const EVIDENCE_PATHS = {
  metadataClassified: "sources/metadata-classified_sources.jsonl",
  classified: "sources/classified_sources.jsonl",
  searchPlan: "sources/search-plan.json",
  screeningCandidates: "sources/semantic-screening-candidates.json",
  screening: "sources/semantic-screening.json",
  evidenceCandidates: "sources/source-evidence-candidates.json",
  chunks: "evidence/chunks.jsonl",
  comparisonDimensions: "evidence/comparison-dimensions.json",
  packets: "evidence/source-packets.json",
  history: "evidence/validated-source-evidence.json",
  activeHistory: "evidence/active-validated-source-evidence.json",
  bibliography: "sources/bibliography.bib",
  citationPlan: "sources/citation_plan.jsonl",
  fulltextManifest: "fulltext/manifest.json",
  fulltextGlob: "fulltext/*.md",
  outline: "outline.json",
  screenRepairReport: "reports/semantic-screen-repair.md",
  packetRepairReport: "reports/source-evidence-repair.md",
  certificationReport: "reports/source-evidence-certification.md",
  certificationStatus: "reports/source-evidence-certification.json",
  finalizationReport: "reports/evidence-depth-finalization.md",
  sufficiencyReport: "reports/evidence-sufficiency.md",
} as const;

export const EVIDENCE_SCHEMA_REFS = {
  screening: "schemas/semantic-screening.schema.json",
  screeningCandidates: "schemas/semantic-screening-candidates.schema.json",
  packets: "schemas/source-packets.schema.json",
  history: "schemas/validated-source-evidence.schema.json",
} as const;

type Scoped = {
  /** Stage-id prefix for this path, e.g. `corpus_recovery_`. Empty for initial. */
  prefix: string;
  /** Guard expression shared by every stage on a conditional path. */
  when?: string;
};

/**
 * The model's only job in the chain: propose packets.
 *
 * It writes exactly one artifact. It does not write the cumulative history —
 * a model-authored stage cannot be the producer of the record that decides
 * whether its own output is trustworthy.
 */
export function sourceEvidenceExtractStage(
  scope: Scoped,
  options: { title: string; instructions: string[]; extraInputs?: string[]; extraSkills?: string[] },
): StageRecord {
  const inputs = [
    EVIDENCE_PATHS.evidenceCandidates,
    EVIDENCE_PATHS.chunks,
    // Declared because the instructions tell the extractor to read it. An
    // instruction that names an artifact the stage never declared is an
    // undeclared read, and the engine cannot stage it into the task workspace.
    EVIDENCE_PATHS.comparisonDimensions,
    ...(options.extraInputs ?? []),
  ];
  return agentStage({
    id: `${scope.prefix}source_evidence_extract`,
    title: options.title,
    owner: "analyst",
    ...(scope.when ? { when: scope.when } : {}),
    inputs,
    optional_inputs: [EVIDENCE_PATHS.fulltextGlob],
    skills: [...inputs, EVIDENCE_PATHS.fulltextGlob, ...(options.extraSkills ?? [])],
    instructions: options.instructions,
    outputs: [
      { path: EVIDENCE_PATHS.packets, schema_ref: EVIDENCE_SCHEMA_REFS.packets },
      EVIDENCE_PATHS.packetRepairReport,
    ],
    validators: ["required_output_exists"],
    validator_commands: [longwriteCommand(["research", "repair-source-evidence", "."])],
    retry: { max_attempts: 2 },
  });
}

/**
 * The deterministic boundary. Everything the acceptance decision depends on is
 * declared here, including the previous history — optional only because the
 * first round legitimately has none.
 */
export function certifySourceEvidenceStage(scope: Scoped): StageRecord {
  return scriptStage({
    id: `${scope.prefix}certify_source_evidence`,
    title: "Certify proposed evidence packets against the retrieved full text",
    owner: "source-curator",
    ...(scope.when ? { when: scope.when } : {}),
    inputs: [EVIDENCE_PATHS.packets, EVIDENCE_PATHS.evidenceCandidates, EVIDENCE_PATHS.screening],
    optional_inputs: [EVIDENCE_PATHS.history, EVIDENCE_PATHS.fulltextGlob],
    outputs: [
      { path: EVIDENCE_PATHS.history, schema_ref: EVIDENCE_SCHEMA_REFS.history },
      EVIDENCE_PATHS.certificationStatus,
      EVIDENCE_PATHS.certificationReport,
    ],
    validators: ["required_output_exists"],
    runtime: "script",
    command: longwriteCommand(["research", "certify-source-evidence", "."]),
  });
}

/**
 * Depth finalization.
 *
 * `withCitationPlan` is the ordering constraint made explicit: a citation plan
 * names outline sections, so it cannot be produced on a path that runs before
 * the outline exists. Corpus gates, by contrast, need finalized depths early
 * enough to stop a doomed run before it drafts.
 */
export function finalizeEvidenceDepthStage(
  scope: Scoped,
  options: { title: string; withCitationPlan: boolean },
): StageRecord {
  return scriptStage({
    id: `${scope.prefix}finalize_evidence_depth`,
    title: options.title,
    owner: "analyst",
    ...(scope.when ? { when: scope.when } : {}),
    inputs: [
      EVIDENCE_PATHS.metadataClassified,
      EVIDENCE_PATHS.screening,
      EVIDENCE_PATHS.packets,
      EVIDENCE_PATHS.history,
      ...(options.withCitationPlan ? [EVIDENCE_PATHS.outline] : []),
    ],
    outputs: [
      EVIDENCE_PATHS.classified,
      EVIDENCE_PATHS.bibliography,
      ...(options.withCitationPlan ? [EVIDENCE_PATHS.citationPlan] : []),
      { path: EVIDENCE_PATHS.activeHistory, schema_ref: EVIDENCE_SCHEMA_REFS.history },
      EVIDENCE_PATHS.finalizationReport,
    ],
    validators: ["required_output_exists", "jsonl_parseable"],
    runtime: "script",
    command: longwriteCommand([
      "research", "finalize-evidence-depth", ".",
      ...(options.withCitationPlan ? [] : ["--without-citation-plan"]),
    ]),
  });
}

/** The truthful stop: refuse to draft a manuscript with nothing behind it. */
export function evidenceSufficiencyStage(): StageRecord {
  return scriptStage({
    id: "evidence_sufficiency",
    title: "Refuse drafting when no source carries validated evidence",
    owner: "source-curator",
    inputs: [EVIDENCE_PATHS.activeHistory],
    optional_inputs: [EVIDENCE_PATHS.history],
    outputs: [EVIDENCE_PATHS.sufficiencyReport],
    validators: ["required_output_exists"],
    runtime: "script",
    command: longwriteCommand(["research", "assert-evidence-sufficiency", "."]),
  });
}
