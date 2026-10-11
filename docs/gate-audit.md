# Release gate audit

Audited 2026-10-11 for the qualification candidate scope `local-survey-v1`
(`paper.survey`, `auto_research_agentic`, `general_paper`, `deep`). It answers,
for every gate assembled by `validateResearchWorkspace`, the plan's three
questions: does it protect integrity, enforce an explicit user requirement, or
is it a writing heuristic?

No gate policy was changed by this audit. Decisions it raises are listed at the
end and require an explicit, documented choice; a policy change is never a
repair shortcut.

## Classification

**I** integrity · **R** explicit or configured requirement (part of the policy
fingerprint) · **H** writing heuristic. "Blocks" is for the audited profile.

| Gate | Class | Blocks | Notes |
|---|---|---|---|
| `research_artifacts_present` | I | yes | Required research artifacts exist. |
| `citation_markers_present` | I | yes | Every marker resolves to a known source. |
| `citation_plan_consistent` | I | yes | Plan identities and joins are stable. |
| `source_coverage` | R | superseded | Replaced by evidence packets when evidence is enabled. |
| `bibliography_consistent` | I | yes | Bibliography matches cited sources. |
| `literature_quality_score` | H | no | Advisory for `general_paper`; reported as guidance. |
| `prose_redundancy` | R | if configured | `quality_control` thresholds; `-1` disables (default for this scope). |
| `research_policy` | R | yes | Configured source policy. |
| `cited_literature_release_gates` | R | yes | `release_gates.min_cited_sources` etc. |
| `citation_url_liveness` | R | yes | `source_policy.require_live_urls`. |
| `codebase_evidence` | I | n/a | Repository studies only. |
| `evidence_coverage` | R | if configured | Uses configured `min_sources_per_taxonomy_cell` in advisory structure mode. |
| `citation_evidence_ledger` | I | yes | Each citation is backed by an exact evidence locator. |
| `taxonomy_direct_evidence` | R | if configured | Configured `min_cited_ab_sources_per_taxonomy_cell` in advisory mode. |
| `target_length` | R | yes | The brief's explicit word target. |
| `review_target` | **H** | **yes** | Fixed model-graded score ≥ 8.0; see decision D1. |
| `empirical_experiment` | I | n/a | Empirical papers only. |
| `claim_support` | I | yes | Now bound to the judged manuscript and evidence revision (see below); threshold see D2. |
| `claim_contradictions` | I | yes | Affirmed and denied claims across chapters. |
| `landmark_coverage`, `landmark_citation_coverage` | R | if configured | Off at 0 (this scope). |
| `full_research_contracts` (`full_corpus_gates`, `full_survey_contract`, …) | R / H | partly | Survey-structure contracts are advisory in `general_paper` (`surveyStructureMode`); corpus contracts follow configured gates. |
| `publication_*`, `latex_*`, `manuscript_build`, `figure_*` | I / R | yes | Build and provenance are integrity; page limits and required sections are configured. |
| `citation_verification` (aggregate) | I | diagnosis only | Asks for diagnosis when every component passes but the aggregate fails. |

## Resolved since the audit

Claim acceptance (`claim_support`) now rests on judgments, not on a number:

- The judge's accepted task binds its judgments to every input it was given
  (`reviews/claim-judgments.binding.json`, written by `review bind-claims`).
  The scorer verifies that binding and withholds the rate when it is stale.
- Release derives support from validated judgments: each must name a chapter
  that cites its source, every sample needs two agreeing reviewers, and every
  citing chapter must be sampled.
- Claims are judged in the normal pipeline before the release assessment, and
  a post-repair measurement refreshes ledger, audit and judgments in order.

The audit's decisions are now explicit, fingerprinted policy in
`research.release_gates`, with defaults equal to the previous behaviour:

- **D1** `min_review_score` (default 8) — used by release and repair criteria.
- **D2** `min_claim_support_rate` (default 0.9) — likewise.
- **D3** `claim_review` (`required` by default): absent required review blocks
  release; when `optional`, release reports claim support as UNVERIFIED.

Whether the review score should remain a blocking gate for `general_paper` is
still a policy choice; it is now a visible, configurable one.
