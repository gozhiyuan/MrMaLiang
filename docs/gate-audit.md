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

## Fixed in this slice

`claim_support` trusted `claim_support_rate` from `reports/metrics.json`
without knowing which manuscript or evidence it described. An evidence refresh
in the quality loop skips the claim judge unless sections are revised, so a
rate judged against the previous revision could release the new paper. Scored
judgments now carry `reviews/claim-judgments.binding.json` (digest of
`chapters/*.md`, `evidence/citation-ledger.jsonl`, `reports/evidence-audit.md`
and the judgments). Release refuses a stale, altered or unbound binding, and the
quality loop re-judges claims whenever it is stale (`claim-binding.test.ts`).

## Decisions required

- **D1 `review_target`.** A model reviewer's composite score gates release at a
  fixed 8.0 for every profile. It is not configurable and not in the policy
  fingerprint, so it is a heuristic acting as an integrity gate. Options: make
  it an explicit configured requirement recorded in the policy, or make it
  advisory for `general_paper` while keeping claim support and citation
  integrity blocking.
- **D2 `claim_support` threshold.** Claim support is integrity, but its 0.9
  threshold is a constant outside the policy fingerprint. Recording it in the
  policy would make a deliberate change visible in qualification ledgers.
- **D3 absent judgments.** `claim_support` and `review_target` pass as
  "skipped" when their artifacts do not exist. The claim judge runs only in a
  quality round that plans a section revision, or once judgments exist and the
  evidence or manuscript has changed. A paper whose review never plans a
  revision is therefore released without any claim-support check. Options: require one claim-judging pass before release (cost: one
  model pass), or report its absence prominently in the release and run
  evaluation as unverified claim support.
