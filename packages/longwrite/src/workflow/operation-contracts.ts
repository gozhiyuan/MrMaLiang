import { CLAIM_BINDING_PATH, CLAIM_JUDGED_INPUTS } from "../lib/ops/claim-binding.js";
/**
 * What each deterministic operation actually reads and writes.
 *
 * Effect envelopes used to be derived from STAGE IDS by substring —
 * `id.includes("fulltext")`, `id.includes("allocate_evidence")`. The thing
 * that touches the filesystem is not the stage id, it is the COMMAND the
 * stage runs, and the compiler schedules the same command under several ids:
 * an initial pass, a corpus-recovery pass, a quality refresh, a final-release
 * pass. Every one of those variants needed the same envelope and each got a
 * different one.
 *
 * Three ways that failed, all reproduced at the commit boundary:
 *
 *   - `research fulltext` writes `reports/fulltext.md` whether or not any
 *     download succeeds. Only the initial variant owned it, so the two
 *     recovery variants failed `undeclared_write` on a successful run.
 *   - `evidence index` chunks `fulltext/*.md`. No variant declared the bodies,
 *     and `buildEvidenceIndex` turns the resulting missing directory into
 *     `entries = []` — so the stage indexed nothing and reported success.
 *   - `quality_reallocate_outline_evidence` runs `evidence allocate`, but the
 *     substring `allocate_evidence` does not appear in
 *     `reallocate_outline_evidence`. It matched no rule and received none of
 *     the operation's envelope.
 *
 * A stage-id rule also cannot be audited: adding a variant fails nothing.
 * Keying on the operation means every variant shares one object, so a contract
 * is stated once and a new stage cannot be born incomplete.
 *
 * Scope: this table is the effect surface of the COMMAND — including the
 * transitive reads of its helpers, its conditional and optional outputs, and
 * the intentional repairs its validators perform. Stage-specific inputs (a
 * recovery plan, a dispatch record) stay on the stage, where they belong.
 */

export type OperationContract = {
  /** Paths the operation reads, beyond whatever the stage itself declares. */
  readonly reads?: readonly string[];
  /** Paths the operation may write. Owning a path never written is free; not
   *  owning one that is written costs the whole attempt. */
  readonly owns?: readonly string[];
};

/**
 * Selection reserves targets before ranking and settles them afterwards.
 *
 * Shared by every selector because `reserveForSelector` is: full-text
 * selection, evidence allocation, and both candidate selectors call it. A
 * selector that cannot read the ledger sees no reservations and hands a
 * reserved landmark's slot to whatever ranked highest; one that cannot write
 * it fails to commit the reservation it just made.
 */
const RESERVATION: OperationContract = {
  reads: [
    "research/target-ledger.json", "sources/selector-exclusions.json",
    // `reserveForSelector` calls `reconcileTargetProgress` BEFORE ranking, and
    // that advances each reserved target to the furthest status its artifacts
    // of record support. Those artifacts are the dependency: without them
    // every status reads as unreached, a certified reserved landmark stays at
    // `fulltext_ingested` forever, and it is never allocated to a section.
    // Reconciliation is silent about missing files, so the symptom is a target
    // that simply never advances rather than an error.
    "sources/classified_sources.jsonl",
    "fulltext/*.md",
    "evidence/active-validated-source-evidence.json",
    "evidence/citation-ledger.jsonl",
  ],
  owns: ["research/target-ledger.json", "sources/selector-exclusions.json"],
};

/** Everything the full research domain validator inspects. It is one
 *  validator, so both stages that invoke it need one input set; the narrower
 *  of the two diagnosed present artifacts as missing. */
const RELEASE_SURFACE: readonly string[] = [
  "chapters/**", "sources/**", "evidence/**", "reports/**", "research/**",
  "outline.json", "outline.md", "paper/**", "figures/**", "build/**", "tables/**",
  "data/**", "reviews/**",
];

function merge(...contracts: OperationContract[]): OperationContract {
  return {
    reads: [...new Set(contracts.flatMap((contract) => contract.reads ?? []))],
    owns: [...new Set(contracts.flatMap((contract) => contract.owns ?? []))],
  };
}

export const OPERATION_CONTRACTS: Readonly<Record<string, OperationContract>> = {
  // ---- claim support ---------------------------------------------------
  // Scoring stamps which manuscript and evidence revision was judged; the
  // dispatch metric re-judges when that revision is no longer current.
  // The judge's accepted task binds what it was given; the scorer and the
  // dispatch metric only verify that binding against the current revision.
  "review bind-claims": {
    reads: ["reviews/claim-judgments.jsonl", ...CLAIM_JUDGED_INPUTS],
    owns: [CLAIM_BINDING_PATH],
  },
  "review claims": {
    reads: ["reviews/claim-judgments.jsonl", CLAIM_BINDING_PATH, ...CLAIM_JUDGED_INPUTS],
  },
  "research dispatch-metrics": {
    reads: ["reports/action-dispatch-research.json", "reviews/revision-action-plan.json",
      "reviews/claim-judgments.jsonl", CLAIM_BINDING_PATH, ...CLAIM_JUDGED_INPUTS],
  },
  // ---- retrieval -------------------------------------------------------
  "research assess": {
    // Coverage supersedes the provisional citation plan once allocation has
    // committed. Without this optional read, isolation silently falls back to
    // requiring citations for metadata-only candidates excluded from evidence.
    reads: ["sources/classified_sources.jsonl", "sources/citation_plan.jsonl",
      "chapters/*.md", "sources/bibliography.bib", "evidence/coverage.json"],
    owns: ["reports/research-assessment.json", "reports/research-assessment.md", "sources/source_upgrade_plan.jsonl"],
  },
  "research recall": {
    // The plan is the point of the planning stage: without it recall queries
    // the bare topic and silently drops planned variants and exclusions.
    reads: ["sources/search-plan.json", "research/landmark-candidates.json"],
    owns: ["reports/recall-plan.md"],
  },
  "research fulltext-plan": merge(RESERVATION, {
    reads: ["sources/classified_sources.jsonl", "sources/semantic-screening.json"],
    owns: ["fulltext/selection-plan.json", "fulltext/acquisition-items.json"],
  }),
  "research fulltext-item": {
    reads: ["sources/classified_sources.jsonl", "fulltext/selection-plan.json", "fulltext/acquisition-items.json",
      "fulltext/manifest.json", "fulltext/items/{{item.id}}.json", "fulltext/{{item.id}}.md", "sources/documents/{{item.id}}.*"],
    owns: ["fulltext/items/{{item.id}}.json", "fulltext/{{item.id}}.md", "sources/documents/{{item.id}}.*"],
  },
  "research fulltext-finalize": merge(RESERVATION, {
    reads: ["sources/classified_sources.jsonl", "fulltext/selection-plan.json", "fulltext/acquisition-items.json",
      "fulltext/items/*.json", "fulltext/*.md", "sources/documents/**"],
    owns: ["fulltext/manifest.json", "reports/fulltext.md"],
  }),
  "research fulltext": merge(RESERVATION, {
    // Ingestion ranks candidates by the prior semantic decision when one
    // exists; without it, it falls back to metadata ranking and quietly
    // re-decides what the screening stage already decided.
    //
    // The cache is READ, not merely owned. Reuse needs the retrieved body and
    // the original document to be present, not just a manifest naming them —
    // and the manifest it rewrites is an allowed write, so with the bodies
    // hidden by isolation a refresh that should have performed zero fetches
    // performed three, failed them all offline, and replaced a record of
    // successful ingestion with one of failure.
    reads: [
      "sources/classified_sources.jsonl", "sources/semantic-screening.json",
      "fulltext/manifest.json", "fulltext/selection-plan.json", "fulltext/*.md", "sources/documents/**",
    ],
    owns: ["fulltext/**", "fulltext/manifest.json", "sources/documents/**", "reports/fulltext.md"],
  }),
  "research expand": {
    // One command that runs the whole expansion pipeline: it writes a search
    // plan, then recalls, enriches, scores, classifies and re-selects. Its
    // `mergeExisting` cannot preserve a corpus it cannot read.
    reads: [
      "sources/**", "research/**", "evidence/**", "fulltext/**", "reports/**",
      "reviews/action-plan.json", "outline.json",
    ],
    owns: [
      "sources/**", "research/**", "fulltext/**", "evidence/**",
      "reports/research-expansion.md", "reports/recall-plan.md", "reports/fulltext.md",
      "reports/metrics.json",
      // The transitive reports of the sub-pipelines this one command runs.
      // Each is written by the helper it belongs to — enrichment, reference
      // seeding, provider tooling — and an undeclared one fails the whole
      // attempt even though the expansion itself succeeded. The checkpoint is
      // the worst to lose: a resumed expansion reads it.
      "reports/metadata-enrichment.md", "reports/reference-seeds.md",
      "reports/research-expansion-checkpoint.json", "reports/research-tooling.md",
      "sources/metadata-upgrades.jsonl",
    ],
  },
  "evidence validate-ledger": {
    // The revise-sections action validates its own output in the same task
    // workspace.  Consolidation resolves every marker through the classified
    // catalog and the matching section packet before rewriting the ledger.
    // Omitting either made a good repair fail after it had already written
    // prose, with an ENOENT from the isolated validator rather than an
    // actionable citation finding.
    reads: ["sources/classified_sources.jsonl", "chapters/**", "evidence/section-*.json"],
    owns: ["evidence/citation-ledger.jsonl"],
  },
  "research repair-bibliography": {
    reads: ["sources/classified_sources.jsonl"],
    owns: ["sources/bibliography.bib", "reports/bibliography-repair.md"],
  },
  "research repair-source-metadata": {
    reads: ["sources/classified_sources.jsonl", "sources/citation-verification.jsonl"],
    owns: [
      "sources/classified_sources.jsonl", "sources/metadata-replacement-requests.json",
      "sources/source-identities.jsonl", "reports/source-identities.md",
      "sources/citation-verification.jsonl", "reports/source-verification.md",
      "reports/source-metadata-repair.md",
    ],
  },
  "review request-clarification": {
    reads: ["reviews/action-plan.json"],
    owns: ["reviews/clarification-request.md"],
  },
  "research reconcile-targets": {
    reads: ["research/target-ledger.json", "research/retrieval-brief.json", "sources/classified_sources.jsonl"],
    owns: ["research/target-ledger.json", "research/retrieval-brief.json"],
  },
  "research select-semantic-candidates": merge(RESERVATION, {
    reads: ["sources/classified_sources.jsonl"],
    owns: ["sources/semantic-screening-candidates.json"],
  }),
  "research select-source-evidence-candidates": merge(RESERVATION, {
    reads: ["sources/classified_sources.jsonl", "sources/semantic-screening.json", "fulltext/manifest.json", "fulltext/*.md"],
    owns: ["sources/source-evidence-candidates.json"],
  }),

  // ---- evidence --------------------------------------------------------
  "evidence index": {
    // The bodies, not just the manifest naming them.
    reads: ["sources/classified_sources.jsonl", "fulltext/*.md", "fulltext/manifest.json"],
    owns: [
      "evidence/chunks.jsonl", "evidence/index.sqlite", "evidence/manifest.json",
      // Written only when the hybrid backend is configured.
      "evidence/embeddings.jsonl",
    ],
  },
  "evidence allocate": merge(RESERVATION, {
    reads: [
      "sources/classified_sources.jsonl", "outline.json",
      "evidence/index.sqlite", "evidence/manifest.json", "evidence/chunks.jsonl", "evidence/embeddings.jsonl",
    ],
    owns: ["evidence/**", "evidence/section-*.json", "evidence/coverage.json"],
  }),
  "evidence consolidate": {
    reads: ["sources/classified_sources.jsonl", "evidence/section-*.json", "chapters/**", "evidence/citation-ledger.jsonl"],
    owns: ["evidence/citation-ledger.jsonl"],
  },

  "research finalize-evidence-depth": {
    reads: [
      "sources/metadata-classified_sources.jsonl", "sources/classified_sources.jsonl",
      "evidence/validated-source-evidence.json", "evidence/source-packets.json",
      "sources/semantic-screening.json", "outline.json",
    ],
    // `--without-citation-plan` suppresses the plan on the pre-outline call.
    // Every variant owns it regardless: owning a path this run does not write
    // is free, while the variant that does write it must not be the only one
    // permitted to, or the contract depends on which flag someone passed.
    owns: [
      "sources/classified_sources.jsonl", "sources/bibliography.bib", "sources/citation_plan.jsonl",
      "evidence/active-validated-source-evidence.json", "reports/evidence-depth-finalization.md",
    ],
  },

  // ---- outline and prose ----------------------------------------------
  "draft section": {
    // Scaffold drafting places citation markers from the plan; without it the
    // command threw ENOENT on a workspace whose canonical copy had one.
    reads: [
      "outline.json", "outline.md", "project_brief.md", "reviews/artifact-plan.json",
      "sources/classified_sources.jsonl", "sources/citation_plan.jsonl",
      "evidence/section-*.json", "fulltext/*.md",
    ],
  },
  "research survey-contract": {
    // `restoreOutlineChapterIds` reads `chapters/` to learn which identities
    // already exist. Absent, a renamed section looks like there was no
    // identity to conflict with, and an outline/chapter mismatch reports
    // `chapter_outline_identity: true`.
    reads: ["longwrite.yaml", "sources/classified_sources.jsonl", "outline.json", "chapters/**"],
    owns: [
      "reports/survey-contract.json", "reports/survey-contract.md",
      "tables/related-work-matrix.md",
      // An intentional repair: the contract check rewrites the outline when it
      // can restore a missing chapter identity, rather than only reporting it.
      "outline.json", "figures/placement-plan.json",
    ],
  },
  "research verify": {
    reads: ["chapters/**", "sources/classified_sources.jsonl", "sources/bibliography.bib"],
    owns: [
      "sources/citation-verification.jsonl", "reports/source-verification.md",
      // `--section x` writes the same two artifacts suffixed with the section.
      "sources/citation-verification-*.jsonl", "reports/source-verification-*.md",
    ],
  },

  // ---- build and release ----------------------------------------------
  "build research": {
    reads: [
      "chapters/**", "sources/**", "evidence/**", "figures/**", "paper/**",
      "tables/**", "data/**", "references/**", "reports/**",
      // Section naming and placement come from the outline; selected metadata
      // plots come from the artifact plan. Omitted, the build silently fell
      // back to generated names and dropped plot intents.
      "outline.json", "reviews/artifact-plan.json",
    ],
    owns: [
      "evidence/citation-ledger.jsonl", "figures/**", "paper/**", "build/**", "data/**",
      "tables/**", "tables/*.md", "scripts/plot_source_years.py",
      "reports/figures-build.md", "reports/latex-build.md", "reports/visual-plan-repair.md",
    ],
  },
  "build visual-review": {
    reads: ["build/**", "paper/**", "figures/**", "reports/metrics.json"],
    owns: ["reports/metrics.json", "reviews/**"],
  },
  "validate visual-review": {
    // This validator runs after the model stage and records the validated
    // verdict in the shared metric snapshot.  It must therefore be present
    // in the unit envelope even when the model stage supplied a hand-audited
    // QA-artifact envelope of its own.
    reads: ["build/manuscript.pdf", "reports/visual-render-manifest.json", "reports/metrics.json"],
    owns: ["reviews/visual-qa.json", "reviews/visual-qa.md", "reports/metrics.json"],
  },
  "research corpus-gates": {
    reads: ["sources/**", "research/**", "evidence/**", "reports/metrics.json"],
    owns: ["reports/metrics.json"],
  },
  "research generate-final-release-plan": {
    // The planner routes on `repair_stalled_rounds`. It catches a missing
    // metrics file and assumes zero, so an unreadable snapshot does not fail —
    // it silently requests more automated research at exactly the point the
    // configured stall policy calls for operator intervention.
    reads: [
      "reports/metrics.json", "reports/final-release-progress.json",
      "reports/longwrite-validation.json", "reports/release-gates.json",
      "reports/action-acceptance.json", "reviews/**", "sources/**", "evidence/**",
    ],
    owns: ["reviews/action-plan.json", "reports/final-release-plan-repair.md"],
  },
  "validate research": {
    reads: RELEASE_SURFACE,
    owns: ["reports/metrics.json"],
  },
  "publication package": {
    // Packaging copies `paper/` recursively into the bundle. Reading two TeX
    // files produced a bundle with no section sources and still stamped it
    // `release_ready: true`.
    reads: [
      "paper/**", "outline.json", "build/**", "figures/**", "tables/**", "references/**",
      "sources/bibliography.bib", "reports/longwrite-validation.json", "reports/release-gates.json",
    ],
    owns: ["build/submission/**"],
  },

  // ---- scoring (run as validator commands on model stages) -------------
  "validate scorecard": {
    reads: ["reports/metrics.json", "reports/score-history.json", "reviews/**"],
    owns: ["reports/metrics.json", "reports/score-history.json"],
  },
  "review score": {
    reads: ["reports/metrics.json", "reports/score-history.json", "reviews/**"],
    // The scorer also materializes the category-regression report. It is a
    // durable review result, not diagnostic scratch output, so an isolated
    // review unit must declare and commit it alongside its score history.
    owns: ["reports/metrics.json", "reports/score-history.json", "reports/regressions.md"],
  },
};

/**
 * Artifacts a command MERGES into rather than replaces.
 *
 * `owns` permits a write; it does not copy the previous file into the task
 * workspace. So a command that reads a shared artifact, adds its own keys and
 * writes it back saw an EMPTY file and wrote only its own contribution — the
 * commit diff accepted that as a legitimate owned write, and values other
 * stages had recorded were gone. Reproduced with `render_visual_review`:
 * canonical metrics held three unrelated values, the isolated result held one.
 *
 * Deliberately a list and not "every owned path". A stage that truly REPLACES
 * its output must not be handed the old copy: staging it invites a command to
 * merge into stale content, and it widens the task workspace for no reason.
 * Membership here is a claim about the writer's semantics.
 *
 * Reading the previous value is necessary but not sufficient: two stages that
 * merge the same artifact concurrently still need the engine's serialization.
 */
const MERGED_STATE: readonly string[] = [
  "reports/metrics.json",
  "reports/score-history.json",
  "research/target-ledger.json",
  "research/retrieval-brief.json",
  "sources/selector-exclusions.json",
  "fulltext/manifest.json",
  "evidence/citation-ledger.jsonl",
  "evidence/manifest.json",
];

/** Which of these owned paths must also be staged as reads. */
export function mergedStateReads(owned: readonly string[]): string[] {
  return MERGED_STATE.filter((path) => owned.includes(path));
}

/**
 * Commands reviewed and found to need nothing beyond their declared outputs.
 *
 * An operation absent from BOTH this list and `OPERATION_CONTRACTS` used to
 * resolve to "no extra effects", which is indistinguishable from a reviewed
 * decision that it needs none. `research generate-final-release-plan` was lost
 * that way: the stage-id rule it replaced had granted it `reports/**`, the
 * registry granted nothing, and the planner began reading an absent metrics
 * file as a stall count of zero — so it requested more automated research at
 * the exact point the policy called for an operator.
 *
 * Membership here is a claim someone checked. `tests/operation-contracts.test.ts`
 * fails when a command belongs to neither, so a new command cannot arrive
 * silently effect-free.
 */
export const OPERATIONS_WITHOUT_EXTRA_EFFECTS: readonly string[] = [
  // Triaged against each stage's own declarations: every path these write is
  // already named by the stage's `outputs`, and their repair-validator
  // backups are derived generically by `normalizationBackupPaths`. Validators
  // and repair passes dominate the list because they read what they were
  // given and rewrite the one artifact they were asked to fix.
  //
  // This is stage-declaration triage, not a per-command transitive audit of
  // every helper each one calls. `research expand` is the standing warning
  // that a single command can run a whole pipeline; anything moved onto this
  // list later needs the same scrutiny that found those four reports.
  "evidence audit",
  "metrics acquire",
  "metrics evaluate",
  "research assert-evidence-sufficiency",
  "research assess-final-release-progress",
  "research assess-reachability",
  "research certify-source-evidence",
  "research citation-repair-packet",
  "research cited-source-upgrade-packet",
  "research classify",
  "research comparison-registry",
  "research enrich",
  "research final-release-baseline",
  "research gate-reachability",
  "research reconcile-identities",
  "research repair-citation-plan",
  "research repair-corpus-recovery-plan",
  "research repair-semantic-screen",
  "research repair-source-evidence",
  "research score",
  "research snowball",
  "research venue-upgrade",
  "review assess-disagreement",
  "review diagnose-objective",
  "review outline-approval",
  "review repair-artifact-plan",
  "review repair-claims",
  "review repair-outline-review",
  "review score-outline-readiness",
  "review split-action-plan",
  "review structure",
  "review validate-adjudication",
  "review validate-diagnosis",
  "review validate-outline-reopen",
  "validate figures",
  "validate landmarks",
  "validate latex",
  "validate search-plan",
  "validate visual-review",
];

/**
 * Transitive read/write audit for the deliberately-empty half of the
 * operation registry.
 *
 * `OPERATIONS_WITHOUT_EXTRA_EFFECTS` does **not** mean an operation has no
 * effects. It means that its complete effect surface is supplied by the
 * stage declaration itself, rather than needing an additional operation-wide
 * envelope.  This table records the concrete boundary reviewed for every
 * such operation.  The companion contract test compiles the real live
 * topology and checks every variant against these anchors using MalaClaw's
 * own envelope matcher.
 *
 * Keeping this separate from `OPERATION_CONTRACTS` matters: putting these
 * paths into that registry would make every operation own a union of outputs
 * which some variants intentionally never produce; leaving only a string
 * list made the conclusion impossible to inspect or regression-test.
 */
export type TransitiveOperationAudit = {
  /** Command entry point inspected, relative to the LongWrite package. */
  readonly implementation: string;
  /** Inputs that are required across every compiled variant. */
  readonly reads: readonly string[];
  /** Concrete outputs the stage's own declaration must permit. */
  readonly writes: readonly string[];
};

export const TRANSITIVE_OPERATION_AUDIT: Readonly<Record<string, TransitiveOperationAudit>> = {
  "evidence audit": { implementation: "commands/evidence.ts#runEvidenceAudit", reads: ["evidence/citation-ledger.jsonl"], writes: ["reports/evidence-audit.json", "reports/evidence-audit.md"] },
  "metrics acquire": { implementation: "commands/metrics.ts#runMetricsAcquire", reads: ["longwrite.yaml"], writes: ["reports/measurements.json"] },
  "metrics evaluate": { implementation: "commands/metrics.ts#runMetricsEvaluate", reads: ["longwrite.yaml"], writes: ["reports/measurements.json"] },
  "research assert-evidence-sufficiency": { implementation: "commands/research.ts#runResearchAssertEvidenceSufficiency", reads: ["evidence/active-validated-source-evidence.json"], writes: ["reports/evidence-sufficiency.md"] },
  "research assess-final-release-progress": { implementation: "commands/research.ts#runResearchAssessFinalReleaseProgress", reads: ["reports/final-release-baseline.json", "reports/release-gates.json"], writes: ["reports/final-release-progress.json", "reports/action-acceptance.json", "reports/metrics.json"] },
  "research assess-reachability": { implementation: "commands/research.ts#runResearchAssessReachability", reads: ["sources/**", "outline.json"], writes: ["reports/reachability-verdict.json"] },
  "research certify-source-evidence": { implementation: "commands/research.ts#runResearchCertifySourceEvidence", reads: ["evidence/source-packets.json", "sources/semantic-screening.json"], writes: ["evidence/validated-source-evidence.json", "reports/source-evidence-certification.json"] },
  "research citation-repair-packet": { implementation: "commands/research.ts#runResearchCitationRepairPacket", reads: ["evidence/citation-ledger.jsonl", "chapters/*.md"], writes: ["reviews/citation-repair-packet.json"] },
  "research cited-source-upgrade-packet": { implementation: "commands/research.ts#runResearchCitedSourceUpgradePacket", reads: ["sources/classified_sources.jsonl", "chapters/*.md"], writes: ["reviews/cited-source-upgrade-packet.json"] },
  "research classify": { implementation: "commands/research.ts#runResearchClassify", reads: ["sources/scored_sources.jsonl"], writes: ["sources/classified_sources.jsonl", "sources/bibliography.bib"] },
  "research comparison-registry": { implementation: "commands/research.ts#runResearchComparisonRegistry", reads: ["evidence/validated-source-evidence.json"], writes: ["evidence/comparison-dimensions.json"] },
  "research enrich": { implementation: "commands/research.ts#runResearchEnrich", reads: ["sources/deduped_sources.jsonl"], writes: ["sources/metadata-upgrades.jsonl", "reports/metadata-enrichment.md"] },
  "research final-release-baseline": { implementation: "commands/research.ts#runResearchFinalReleaseBaseline", reads: ["reports/evidence-audit.json", "reports/release-gates.json"], writes: ["reports/final-release-baseline.json"] },
  "research gate-reachability": { implementation: "commands/research.ts#runResearchGateReachability", reads: ["sources/classified_sources.jsonl", "outline.json"], writes: ["reports/gate-reachability.json", "reports/gate-reachability.md"] },
  "research reconcile-identities": { implementation: "commands/research.ts#runResearchReconcileIdentities", reads: ["sources/classified_sources.jsonl"], writes: ["sources/source-identities.jsonl", "reports/source-identities.md"] },
  "research repair-citation-plan": { implementation: "commands/research.ts#runResearchRepairCitationPlan", reads: ["sources/classified_sources.jsonl", "outline.json"], writes: ["sources/citation_plan.jsonl"] },
  "research repair-corpus-recovery-plan": { implementation: "commands/research.ts#runResearchRepairCorpusRecoveryPlan", reads: ["reports/corpus-gates.json", "fulltext/manifest.json"], writes: ["reports/corpus-recovery-plan.json"] },
  "research repair-semantic-screen": { implementation: "commands/research.ts#runResearchRepairSemanticScreen", reads: ["sources/semantic-screening-candidates.json"], writes: ["sources/semantic-screening.json", "reports/semantic-screen-repair.md"] },
  "research repair-source-evidence": { implementation: "commands/research.ts#runResearchRepairSourceEvidence", reads: ["sources/source-evidence-candidates.json", "evidence/chunks.jsonl"], writes: ["evidence/source-packets.json", "reports/source-evidence-repair.md"] },
  "research score": { implementation: "commands/research.ts#runResearchScore", reads: ["sources/deduped_sources.jsonl"], writes: ["sources/scored_sources.jsonl"] },
  "research snowball": { implementation: "commands/research.ts#runResearchSnowball", reads: ["sources/deduped_sources.jsonl"], writes: ["sources/snowball_results.jsonl", "reports/snowball.md"] },
  "research venue-upgrade": { implementation: "commands/research.ts#runResearchVenueUpgrade", reads: ["sources/deduped_sources.jsonl"], writes: ["sources/venue-upgrades.jsonl", "reports/venue-upgrade.md"] },
  "review assess-disagreement": { implementation: "lib/ops/adjudication.ts#assessReviewDisagreement", reads: ["reviews/scorecard.json", "reports/metrics.json"], writes: ["reports/review-disagreement.json"] },
  "review diagnose-objective": { implementation: "commands/research.ts#runReviewDiagnoseObjective", reads: ["repair/**", ".malaclaw/flow/engine-snapshot/observations.json"], writes: ["repair/diagnosis-packet.json"] },
  "review outline-approval": { implementation: "lib/ops/outline-review.ts#writeOutlineApprovalBrief", reads: ["outline.json", "reports/outline-readiness.md"], writes: ["reports/outline-approval.md"] },
  "review repair-artifact-plan": { implementation: "lib/ops/artifact-plan.ts#repairAgenticArtifactPlan", reads: ["outline.json", "evidence/coverage.json"], writes: ["reviews/artifact-plan.json", "reports/artifact-plan-repair.md"] },
  "review repair-claims": { implementation: "lib/ops/claim-gate.ts#repairClaimJudgments", reads: ["chapters/*.md", "evidence/citation-ledger.jsonl"], writes: ["reviews/claim-judgments.jsonl", "reports/claim-judgment-repair.md"] },
  "review repair-outline-review": { implementation: "lib/ops/outline-review.ts#repairOutlineReview", reads: ["outline.json", "reports/survey-contract.md"], writes: ["reviews/outline-review.json", "reports/outline-review-repair.md"] },
  "review score-outline-readiness": { implementation: "lib/ops/outline-review.ts#scoreOutlineReadiness", reads: ["reviews/outline-review.json", "reports/survey-contract.json"], writes: ["reports/outline-readiness.md", "reports/metrics.json"] },
  "review split-action-plan": { implementation: "lib/ops/action-plan.ts#splitAgenticActionPlan", reads: ["reviews/action-plan.json"], writes: ["reviews/research-action-plan.json", "reviews/outline-action-plan.json", "reviews/revision-action-plan.json"] },
  "review structure": { implementation: "lib/ops/structure-audit.ts#auditSurveyStructure", reads: ["outline.json"], writes: ["reports/structure-audit.json", "reports/structure-audit.md"] },
  "review validate-adjudication": { implementation: "lib/ops/adjudication.ts#validateAdjudication", reads: ["reviews/scorecard.json", "reports/review-disagreement.json"], writes: ["reviews/adjudication/review_score.json"] },
  "review validate-diagnosis": { implementation: "commands/research.ts#runReviewValidateDiagnosis", reads: ["repair/diagnosis-packet.json"], writes: ["reviews/diagnosis.json"] },
  "review validate-outline-reopen": { implementation: "lib/ops/outline-review.ts#validateOutlineReopen", reads: ["reviews/action-plan.json", "reports/survey-contract.json"], writes: ["reports/outline-reopen.md"] },
  "validate figures": { implementation: "commands/validate.ts#runValidateFigures", reads: ["figures/**", "paper/**"], writes: ["reports/figures-build.md"] },
  "validate landmarks": { implementation: "commands/validate.ts#runValidateLandmarks", reads: ["project_brief.md"], writes: ["research/landmark-candidates.json"] },
  "validate latex": { implementation: "commands/validate.ts#runValidateLatex", reads: ["paper/**", "chapters/**"], writes: ["reports/latex-build.md"] },
  "validate search-plan": { implementation: "commands/validate.ts#runValidateSearchPlan", reads: ["research/landmark-candidates.json"], writes: ["sources/search-plan.json"] },
  "validate visual-review": {
    implementation: "commands/validate.ts#runValidateVisualReview",
    // The schema validator reduces its pass/fail result into the durable
    // metric snapshot.  It is therefore a merge writer, even though the
    // model-owned visual-review stage itself only emits QA artifacts.
    reads: ["build/manuscript.pdf", "reports/visual-render-manifest.json", "reports/metrics.json"],
    writes: ["reviews/visual-qa.json", "reviews/visual-qa.md", "reports/metrics.json"],
  },
};

/** The subcommand path an invocation names, e.g. `evidence index`. Values —
 *  topics, limits, the `.` workspace argument — are not part of an
 *  operation's identity, and everything from the first flag on is a flag or a
 *  flag's value. */
export function operationKey(command: unknown): string | undefined {
  const args = (command as { args?: unknown })?.args;
  if (!Array.isArray(args)) return undefined;
  const words: string[] = [];
  // args[0] is the CLI entry script.
  for (const token of args.slice(1)) {
    if (typeof token !== "string") continue;
    if (token.startsWith("--")) break;
    if (token === "." || !/^[a-z][a-z0-9-]*$/.test(token)) continue;
    words.push(token);
  }
  return words.length > 0 ? words.join(" ") : undefined;
}

/**
 * Every operation a stage executes: the command it runs, plus the validator
 * commands that run after it.
 *
 * A model-authored stage has no command of its own, but its scorecard
 * validator still merges `reports/metrics.json` and appends to score history.
 * Those are effects of the stage and have to be declared by it.
 */
export function stageOperations(stage: Record<string, unknown>): string[] {
  const validators = Array.isArray(stage.validator_commands) ? stage.validator_commands : [];
  return [...new Set([stage.command, ...validators]
    .map((command) => operationKey(command))
    .filter((key): key is string => key !== undefined))];
}

/** The combined contract for everything a stage runs. */
export function stageOperationContract(stage: Record<string, unknown>): OperationContract {
  const contracts = stageOperations(stage)
    .map((key) => OPERATION_CONTRACTS[key])
    .filter((contract): contract is OperationContract => contract !== undefined);
  return contracts.length === 0 ? {} : merge(...contracts);
}
