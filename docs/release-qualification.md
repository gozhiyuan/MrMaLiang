# Release qualification

One successful flagship run demonstrates one successful path. It is not
evidence of reliability for thousands of users, and it should never be
reported as such.

This document defines what has to pass before a release claims broad
robustness, and — more importantly — how to count outcomes so that a
correct refusal is not averaged together with a crash.

## Required gates

Every change:

```bash
npm run build
npm test
npm run release:check      # check:versions, full test run, template list
git diff --check
```

For MalaClaw:

```bash
npm run build && npm test
npm run build --prefix dashboard && npm test --prefix dashboard   # when the dashboard changed
```

A workflow-topology change additionally needs a fresh temporary workspace
exercised through the public `maliang` CLI. Compiling is not running; the
compiler and the engine disagree only in ways a real workspace reveals.

**A hanging suite is a diagnosis, not a pass.** `npm test` completing is not
the gate; `npm test` completing *and reporting* is. See
`auto-research-agentic-dryrun.test.ts`: it drives a real 24-iteration
`flow run --simulate` with `execFileSync`, which blocks the worker's event
loop so no test-framework timeout can interrupt it and no reporter line is
emitted. It has a wall-clock deadline of its own and prints per-iteration
progress for exactly this reason. If a suite goes silent, find out why before
assuming it succeeded.

## Automated coverage

See [paper policy and bounded autonomy](paper-policy.md) for the explicit general
policy, checked-module acceptance and separate execution/quality assessment.
`npm run acceptance:matrix` runs the named configuration, evidence, recovery,
engine-state, repair and release cases, including both non-seed paper policies.

Risk-based rather than exhaustive. Each dimension names where it is covered.

| Dimension | Covered by |
| --- | --- |
| Multiple paper topics | `evidence-domains.test.ts` — three non-overlapping subjects |
| Outline review on/off, seed vs. live provider, screening disabled, human approval, repository evidence | `contract-audit.test.ts` — six supported configurations |
| Initial and recovery evidence rounds | `evidence-certification.test.ts` |
| Empty model output | `evidence-certification.test.ts` — insufficient-evidence status |
| Malformed model output | `release-matrix.test.ts` — fenced, non-JSON, wrong shape |
| Contradictory model output | `release-matrix.test.ts` — duplicate and unscreened packets |
| Missing or corrupt full text | `release-matrix.test.ts` — absent, empty, binary |
| Provider timeouts and rate limits | MalaClaw `diagnosis.test.ts` |
| Cancellation and process restart | MalaClaw engine and attempt-journal suites |
| Stale artifacts, incompatible builds | `release-matrix.test.ts`, MalaClaw `health-and-run-isolation.test.ts` |
| Concurrent workspaces, no cross-run leakage | `release-matrix.test.ts` |
| Supported empirical handoffs | `apps/maliang` `empirical-handoff.e2e.test.ts` |

CI uses fake providers and seeded corpora throughout. Live runs are explicit,
opt-in and budgeted; they are never a side effect of running the tests.

## Live rollout

In order, and do not skip a step because the previous one looked clean:

1. A small canary on the repaired path.
2. One fresh flagship on pinned versions.
3. Several unrelated topics with bounded budgets.
4. An opt-in pilot.
5. Wider release, only after reviewing the failure categories below.

## Measure these separately

A single "success rate" hides the distinction that matters most. A run that
stopped because the literature genuinely does not support the paper is the
system working. A run that crashed on configuration it generated itself is
the system broken. Averaging them produces a number that cannot inform any
decision.

| Metric | What it means | Target direction |
| --- | --- | --- |
| Unexpected software failures | The system broke on its own artifacts, configuration, or state | Zero. Each one is a defect. |
| Successful recovery | A bounded recovery loop resolved a real shortfall | Higher is better, but a rising count means upstream quality is falling |
| Correct insufficient-evidence stops | The run refused to draft because nothing supported it | **Not a failure.** Track it; do not optimize it down. |
| Human interventions | An approval or a decision a person had to make | Expected for outline approval; unexpected elsewhere |
| Budget overruns | A limit was exceeded rather than paused at | Zero. A limit that does not hold is not a limit. |
| Invalid artifact acceptance | Something passed a gate that should not have | Zero, and the most serious category here |
| Citation support and manuscript quality | Whether the output is any good | Judged separately; a run can be flawless and the paper still weak |

"Invalid artifact acceptance" is the one to watch hardest. Every other row
describes a run that told the truth about itself.

## What counts as a regression

- A gate that used to refuse something and now accepts it.
- A failure whose diagnosis no longer names a supported next action
  (`malaclaw flow diagnose`).
- A stage that reads an artifact it does not declare
  (`auditWorkflowContracts` should catch this at compile time).
- A generated file overwritten without a conflict being reported.
- Any increase in "unexpected software failures", regardless of what the
  overall completion rate did.
