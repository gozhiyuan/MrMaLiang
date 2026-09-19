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
  // ---- retrieval -------------------------------------------------------
  "research recall": {
    // The plan is the point of the planning stage: without it recall queries
    // the bare topic and silently drops planned variants and exclusions.
    reads: ["sources/search-plan.json", "research/landmark-candidates.json"],
    owns: ["reports/recall-plan.md"],
  },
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
      "fulltext/manifest.json", "fulltext/*.md", "sources/documents/**",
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
    reads: ["sources/classified_sources.jsonl", "outline.json", "chapters/**"],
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
    owns: ["reports/metrics.json", "reports/score-history.json"],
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
  "research assess",
  "research assess-final-release-progress",
  "research assess-reachability",
  "research certify-source-evidence",
  "research citation-repair-packet",
  "research cited-source-upgrade-packet",
  "research classify",
  "research comparison-registry",
  "research dispatch-metrics",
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
  "review claims",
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
