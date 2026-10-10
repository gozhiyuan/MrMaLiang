# Paper policy and bounded autonomy

MalaClaw enforces execution, isolation, commit, budgets and recorded acceptance.
MrMaLiang provides evidence operations and paper evaluations. Workers choose
intellectual moves within the capability catalog; they cannot silently change
targets, evidence provenance, tool grants or accepted-work protections.

## Choose policy before spending

```bash
maliang init <workspace> --template paper.survey --topic "<research question>" --research-paper-profile general_paper
maliang writing plan <workspace>
maliang writing check <workspace>
```

Use `general_github_paper` with `--repository` for material repository claims.
The general policy removes universal page, recency, venue-mix, citation-density
and repetition quotas. It requires at least one cited source, retains source
identity, locally certified claim evidence, citation consistency, semantic
review, audited empirical provenance and release/package validation.

The deterministic survey checker retains nonempty evidence-addressable sections
and stable chapter/outline joins. Taxonomy, two method-family chapters, preferred
roles and a five-source related-work matrix become separate advice. Composite
literature quality is also advice; the measured score is still reported. Neither
an exact excerpt nor a schema-valid model judgment proves scientific truth.

Existing implicit defaults and all four flagship policies stay unchanged.
Flagship numeric/editorial requirements are explicit contracts, not universal
definitions of scholarship. Advanced overrides remain visible requirements.
Plan output lists effective integrity/acceptance/guidance, a stable policy
fingerprint and initial-supply risks. Supply warnings do not claim impossibility:
caps may be per operation and accepted evidence can carry forward.

Intentional policy changes belong in `project-brief.yaml`, followed by preview,
sync and check. They are not a repair shortcut. MalaClaw's pinned-run/rebase
rules still govern whether an existing run can resume on a changed definition.

## Recovery

Diagnosis packets include the real registered strategies, their handled effects
and protected metrics. This is guidance, not a grant: dispatch still narrows a
finding-specific action envelope and checks ownership, budget, freshness and
non-regression. A worker may choose acquisition, revision or outline reopening
only through the existing bounded mechanisms. Exhaustion needs an operator
decision; it does not authorize a larger budget or easier release criteria.

## Evaluate execution and quality separately

```bash
maliang writing report evaluation <workspace>
maliang writing report evaluation <workspace> --quality-review /absolute/path/review.json
```

This command is read-only and operator-only, not an isolated workflow stage. It
does not call a provider or compile a bundle. JSON reports lifecycle, completed
units, pending approvals, recorded tokens, active time and recorded failures by
class. Without engine state, telemetry is unavailable. Recorded counters are
engine observations, not independent provider billing. It requires completed final
validation/packaging, a passing nonempty release report with current policy
provenance, and a present submission source bundle. Legacy reports lacking
policy provenance are incomplete for this assessment, not silently certified.

The first call supplies `input_digest`. Independently review the actual sources,
claims, citations, argument and clean-directory bundle build, then record:

```json
{
  "version": 1,
  "reviewer": "Independent reviewer",
  "method": "human",
  "input_digest": "<64-character digest from the current assessment>",
  "real_sources": true,
  "supported_claims": true,
  "accurate_citations": true,
  "coherent_argument": true,
  "usable_bundle": true,
  "notes": "Record inspected claims/citations and the independent build result."
}
```

Only mark inspected dimensions true. `method: model` is supported and is labeled
as such, not presented as human review. A current all-positive review yields
`reviewed_candidate`; other outcomes are `incomplete`, `needs_review`,
`stale_review` and `rejected`. Non-candidate outcomes exit nonzero. Changes to
prose, evidence, configuration, release report or packaged files invalidate the
review digest. The command does not authenticate reviewer identity or independently
prove the review's assertions; it never overrides the engine or release gates.

## Multi-topic qualification

`npm run acceptance:matrix` includes general/flagship policy tests, three topic
shapes across quick/standard/thorough, false-citation refusal, isolation/commit,
resume, and stale/negative quality-review assessments. The non-seed fake-provider
full-run fixture exercises both the general and flagship graphs, with failed
model gates, human approval, recovery and clean-directory source compilation.

These are software acceptance checks, not proof of paper quality. For rollout,
run separately authorized bounded pilots on historical, mathematical and recent
technical questions. Compare the assessment JSON plus actual independent
reviews: software failures, truthful evidence refusals, provider interruptions,
cost, operator decisions and claim/citation quality. No live pilot is started by
the matrix, and no universal no-stops guarantee is claimed.
