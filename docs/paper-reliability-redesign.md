# Paper reliability redesign

Status: implementation in progress, 2026-10-10. Keep the live flagship stopped
until execution and paper correctness have both been qualified.

## Implemented first milestone

Full-text ingestion now uses `research/fulltext-selection.ts`, a pure selection
planner. It validates complete reservation accounting before any full-text
fetch or output write. Reservation takes precedence over generic citation-depth
preferences; selection does not certify a source or promote its evidence rank.
Missing reserved records block rather than being replaced by ordinary sources.
Explicit typed exclusions remain supported. Multiple targets resolving to one
source use one acquisition slot without erasing their individual obligations.

Ranking remains semantic priority, access availability, depth preference and
quality, with source identity breaking ties. Exclusions apply before fallback.
The downloader executes the returned IDs rather than applying another filter.
The completed acquisition manifest now records the selection and a canonical
input fingerprint. This is not yet a pre-dispatch durable selection plan or
per-source engine acceptance; those remain required.

Full-text cache reuse now binds source identity, acquisition policy and both
retrieved/raw and rendered-text checksums. Existence alone is insufficient.
Changes to source identity, extraction-policy version or PDF permission require
reacquisition, as do corrupt/missing bytes and legacy entries without a binding.
An intact bound cache remains usable during provider outage. Ranking changes
alter the selection fingerprint without unnecessarily redownloading the same
source. Manifest paths are restricted to exact application-owned source paths,
and unsafe source IDs fail before acquisition. Seed raw hashes now cover the
actual written bytes, including their trailing newline. None of this certifies
scientific claims or changes evidence acceptance rules.

Reservation and capacity errors have an opt-in `MALACLAW_FAILURE_V1` wire
adapter at the component CLI boundary when `MALACLAW_UNIT_KEY` is present.
Supporting MalaClaw builds classify them as nonretryable, with an actionable
remediation. Older builds still fail but may use their generic retry policy.
No error classification is guessed for arbitrary exceptions. This creates no
application writes into `.malaclaw/` and no additional failure artifact grant.

First-tranche verification: `release:check` passed (research-protocol 4,
longexperiment 85, longwrite 1,195, maliang 101 tests), including both complete
fake-provider/fake-model paper fixtures; whitespace check passed. The reserved-D
and missing-reservation regressions failed before implementation. The named
acceptance matrix now includes the new selection/failure/recovery/lease cases;
the entire matrix runner was not separately rerun in this tranche. No live
provider/model pilot was restarted.

## Latest cross-repository qualification (2026-10-10)

The next MalaClaw context-propagation tranche passed source type-checking and
1,111 full-suite tests (1 skipped), including ten context regressions. Public
execution remains file-backed; transactional run/control scopes qualify helpers
only and legacy mutation paths refuse partial SQL activation. The paper matrix
on `f502caa5f14e` passed all 270 paper cases and 237 engine cases, then the context
production build passed 247 engine-only cases and dashboard build/93 tests.
These are distinct qualification scopes, not a completed SQL migration.

Complete initial run identity followed: build `0bab452f9ac7` passed 1,117 tests
(1 skipped), an expanded 267-case engine matrix and dashboard build/93 tests.
The public engine now includes the complete pin in its first state save; SQL
helper initialization and its event can commit or roll back together. The full
paper matrix is being rerun against this initialization/context build. Application
checkpoint/domain work and public SQL execution remain incomplete.

The public remote-submission intent/reconciliation tranche then passed 1,101
MalaClaw tests (1 skipped), 237 engine-only matrix cases and all 93 dashboard
tests, with both builds and whitespace checks passing. Runtime digest:
`f502caa5f14e`. Unknown submissions now stop before repeat dispatch across retry,
orphan recovery, runtime override/simulation and reset/reopen; the public CLI
records an explicit provider inspection without approving paper artifacts.
The complete paper matrix subsequently passed all 270 paper cases and its
237-case engine group for this public submission-intent change.
This does not implement generic automatic provider/model reconciliation, the
public SQL backend or the domain milestones below. No live pilot was started.

The latest full matrix passed all 270 paper cases, including both complete
offline fixtures, and 229 engine cases. Its production runtime digest was
`f6ac2c551941`. MalaClaw subsequently rebuilt its orphan-recovery fix as
`86e2d768941c`, then passed 1,093 full-suite tests (1 skipped), including a real
coordinator kill and separate production recovery process proving the saved
remote job is polled/collected instead of resubmitted. This qualifies that
receipt-recovery boundary, not the still-unimplemented public transactional
backend or application checkpoint/domain milestones below. No live pilot was
restarted.
The refreshed engine-only matrix passed 229 cases; dashboard build and all
93 dashboard tests passed. Both repositories passed whitespace checks.

The named acceptance matrix was subsequently run and passed all six paper
groups (261 tests), including both complete offline paper fixtures, plus its
engine group (122 tests). MalaClaw's new transactional store, attempt protocol,
artifact repository/receipts and budget ledger are under qualification, not yet
used by these paper fixtures. After rebuilding the final adapter, the expanded
engine-only matrix passed 129 tests; the full MalaClaw suite passed 995 tests
and 1 skipped. Both workspace builds and whitespace checks passed.

The matrix now rebuilds the actual production code before running tests whose
children import `dist/`. `node scripts/acceptance-matrix.mjs --engine-only`
rechecks the engine group without repeating the long paper fixtures and labels
its result explicitly as engine-only. It is not a substitute for the full paper
matrix after workflow changes. No live provider/model pilot was restarted.

## Committed acquisition selection checkpoint (under qualification)

The next item-level boundary now exists in `fulltext-items.ts`: planning emits
`fulltext/acquisition-items.json`, bound to the complete source catalog, exact
selection, policy and per-source acquisition identity. Source acquisition is
extracted into one primitive that never mutates the shared manifest or target
ledger. Each item writes its own bodies and revision-bound receipt. The
finalizer reads all receipts, rechecks identity and byte hashes, and refuses
missing, failed, stale or corrupt results before publishing the manifest.
Strict selection parsing rejects duplicate identities, excess capacity and
inconsistent reservation accounting. Prior batch caches may be reused only
through the existing identity/policy/byte-verification checks.

Internal item/finalization commands and operation contracts exist, but the
compiler has NOT switched acquisition to per-source foreach units yet. The
item tests qualify separate task diff/commit boundaries and simulated loss of
an uncommitted workspace, not a public-engine process-kill/restart. Real
engine fan-out/resumption, finalization wiring and full paper qualification
remain required. The running release check still uses the preceding built
runtime; it cannot qualify these later source edits. Production rebuild waits
for that process to finish.

Compiled full-text operations now have a preceding `<acquisition-id>_selection_plan`
script unit. This covers initial, corpus-recovery and quality-loop acquisition,
preserves the existing acquisition IDs and conditions, and commits planning
through MalaClaw's ordinary task boundary. The internal planning command makes
no provider call. Acquisition uses `--require-selection-plan` and compares the
strict versioned artifact to the current complete selection and input revision;
missing, malformed, altered or stale plans stop before fetching. Replanning is
required after source, ranking, reservation, capacity or PDF-policy changes.

The plan is not a certificate and successful acquisition is not evidence
approval. Existing direct internal callers may still compute a selection
without a separate plan for compatibility; the compiler's acquisition units
require the committed artifact. Per-source acquisition units, item checkpoint
recovery and expansion-pipeline planning remain unfinished. An interrupted
single acquisition unit still cannot preserve each source independently.

Focused tests cover planner/consumer task isolation, diff/commit and downstream
rematerialization, strict pre-fetch rejection, compiler placement, and actual
manifest validation. Golden manifests and the generated command inventory were
updated for the intentional new unit. The first release-check attempt caught
an invalid instruction shape; it was fixed and the relevant validators now
pass. Complete release qualification is being rerun; the full paper matrix
still needs to be rerun after it. No live
pilot or flagship has been restarted.

## Latest integration qualification (2026-10-10)

The full matrix completed all six groups: 270 paper cases, including both
complete offline fixtures, using MalaClaw production `0bab452f9ac7`. Its engine
group passed 272 source cases; newly added same-authority tests were included
but child fixtures still used that production build. After completion MalaClaw
built `0db5ffee7519`, passed 1,131 full-suite tests (1 skipped), and the expanded
engine-only runner passed 281 cases across 25 files. Dashboard build and 93
tests passed. No paper case was rerun on the newer production build yet.

The new internal TransactionalExecutionServices bundle shares run/control,
attempt, artifact, approval and budget authority. Pinned initialization is
atomic and idempotent; it refuses removed/orphan/legacy state. It is not public
SQL scheduling, legacy migration, or complete paper qualification. The domain
work and live paper-quality qualification below remain required; no paid pilot
or flagship was restarted.

## Domain model to implement next

After public file-backed review binding changed, the full cross-repository
matrix passed 270 paper cases (both complete offline fixtures) and 193 engine
cases. MalaClaw then qualified its internal accepted-revision approval service:
1,075 full-suite tests passed (1 skipped), 209 engine-only matrix cases passed,
and dashboard build/93 tests passed. Decisions, pending gates and events recover
together across actual process kills. Public SQL scheduling/operator integration
and the domain checkpoint work below remain incomplete; these results do not
authorize a flagship or establish live manuscript quality.

After the acquisition-cache changes, `release:check` passed: protocol 4,
longexperiment 85, longwrite 1,203, maliang 101 tests, including both complete
offline paper fixtures. The subsequently added reranking/cache-retention case
passed in the 83-case focused acquisition/operation-boundary suite; it was not
part of that already-running full suite. MalaClaw's later run/control persistence
tranche passed 1,048 tests (1 skipped) and an expanded 182-case engine-only
matrix. These repository results do not establish complete SQL paper execution
or replace live paper-quality qualification.

Latest accepted-task qualification: the full matrix passed 261 paper cases and
156 engine cases. MalaClaw subsequently added receipt-based task restoration,
including a real worker kill after acceptance, then passed 1,027 full-suite tests
(1 skipped) and the refreshed 161-case engine-only matrix. The 261 paper cases
were not repeated after that internal-only restoration change. Public paper
runs still use the file backend; full SQL run integration and the domain work
below are not complete. No live pilot was restarted.

Keep separate aggregates, not one giant mutable record:

- Source catalog: canonical identity, aliases, metadata and acquisition revisions.
- Research targets: paper obligations, scope, reservations and typed exclusions.
- Evidence records: claims bound to source-content and certification-policy revisions.
- Paper plan: section objectives, outline revision and evidence allocations.
- Manuscript revisions: drafts with explicit input revision dependencies.
- Reviews: findings bound to the exact manuscript/evidence revisions reviewed.

Introduce repository interfaces and pure operations around existing artifacts
before replacing formats. Existing JSONL/manifests become versioned interchange
or projections. Do not introduce a second scheduler or direct engine DB writes.
Application aggregate updates travel through MalaClaw's declared task effects.

Distinguish intended reading depth, actual access, relevance, identity and
certified evidence strength. Canonical identity merging must preserve every
target obligation and reject ambiguous merges. An old certificate must not be
reused after source content or applicable policy changes.

## Remaining milestones

1. Source/target repository boundaries, validated revision-bound selection plans
   and compatibility migration for existing artifacts.
2. Evidence, outline and manuscript dependency references. Invalidate affected
   consumers when accepted revisions change; global thesis/outline changes can
   invalidate multiple sections.
3. Per-source acquisition/evidence and per-section draft/revision work units.
   A successful item must survive failure of a different item. Public phases
   remain Research, Evidence, Outline approval, Draft, Review and Package.
4. Consolidate existing registry/routing/action-instance repair; do not create
   another router. Bind findings to revisions, constrain strategy selection,
   distinguish transport retries from repair rounds, reverify the original gate
   and pause with an explanation when strategies are exhausted.
5. Focused agent contexts and phase budget reservations. Hard requirements are
   provenance, citation validity, permissions, budgets and explicit user
   constraints; stylistic preferences normally remain guidance.
6. Full fake-provider/fake-model public-command paper qualification, expanded
   configuration/fault matrix, clean packaged-source compilation and bounded
   live pilots. Review real sources, claims, citations and argument quality,
   not only the final process exit.

## Acceptance scenarios

Include reserved D sources mixed with non-D sources, missing reservations,
explicit exclusions, multiple targets sharing a source, capacity infeasibility,
candidate rotation, rejected revisions, policy drift, unavailable full text,
legacy history, provider outage, malformed responses, outline reopening,
stalled repairs, pending approvals and release artifacts missing or stale.

For the engine boundary, also kill workers/coordinator around commit and
restart through supported public commands. Do not restart the interrupted
canary under a changed runtime pin merely because these focused tests pass.
