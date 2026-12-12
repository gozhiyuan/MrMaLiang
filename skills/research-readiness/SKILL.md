---
name: research-readiness
description: Use when a research manuscript has passing manuscript, claims and asset gates and someone asks whether it is ready. Reruns the four prerequisite mrmaliang gates on the current files, then runs validate-readiness over the whole project and reports exactly what blocks readiness.
---

# Research readiness: one verdict over the whole project

You decide nothing by judgement here. You rerun the gates on the current files and report the readiness
gate's verdict exactly as it is. Only a readiness `pass` may be described as ready, and even then a person
must still review the manuscript before it is published.

## Verbs

| Verb | Command | Kind | Implemented |
|---|---|---|---|
| `mrmaliang.validate-bundle` | `mrmaliang validate-bundle --bundle <dir> --report <file>` | gate | yes |
| `mrmaliang.validate-manuscript` | `mrmaliang validate-manuscript --manuscript <file> --bundle <dir> --report <file>` | gate | yes |
| `mrmaliang.validate-claims` | `mrmaliang validate-claims --manuscript <file> --claims <file> --bundle <dir> --report <file>` | gate | yes |
| `mrmaliang.validate-assets` | `mrmaliang validate-assets --manuscript <file> --assets <dir> --report <file>` | gate | yes |
| `mrmaliang.validate-readiness` | `mrmaliang validate-readiness --project <dir> --report <file>` | gate | yes |

Pass **absolute paths**. Producer results (prepare-sources, render, doctor) never count toward readiness.

## Procedure

1. Confirm the layout: `<project>/manuscript.md`, `<project>/claims.jsonl`, `<project>/bundle/` and
   `<project>/assets/` (an empty directory is fine).
2. Rerun the four prerequisite gates so their reports describe the current files. The readiness gate reads
   exactly these four report paths:

   ```bash
   mrmaliang validate-bundle --bundle <project>/bundle --report <project>/reports/validate-bundle.json
   mrmaliang validate-manuscript --manuscript <project>/manuscript.md --bundle <project>/bundle --report <project>/reports/validate-manuscript.json
   mrmaliang validate-claims --manuscript <project>/manuscript.md --claims <project>/claims.jsonl --bundle <project>/bundle --report <project>/reports/validate-claims.json
   mrmaliang validate-assets --manuscript <project>/manuscript.md --assets <project>/assets --report <project>/reports/validate-assets.json
   ```

   If any of them does not pass, stop and route it: manuscript and asset failures to research-revise, claims
   failures to research-review (coverage) or research-revise (verdicts), blocked runs to the environment.
3. Run the readiness gate:

   ```bash
   mrmaliang validate-readiness --project <project> --report <project>/reports/validate-readiness.json
   ```

## Reading the readiness report

Read `status` and compare it with the exit code: 0 `pass`, 1 `fail`, 2 `invalid`, 3 `blocked`, 4 `error`. If
they disagree, the report is missing or it does not parse, treat the run as `error`. The findings:

- `readiness.validate-bundle`, `-manuscript`, `-claims`, `-assets`: whether each prerequisite report exists,
  passed and matches the current input digests. `Stale gate report` means a file changed after that gate
  ran: rerun step 2.
- `readiness.manuscript_complete`, `readiness.citation_identity`, `readiness.review_coverage`,
  `readiness.review_findings`, `readiness.asset_checks`: the project-level checks; an `error` message lists
  the items at fault.

`readiness.citation_identity` fails with `unverified source identity` until a person confirms that each
cited source really is the work it claims to be. **You must never confirm a source's identity yourself.**
Ask the person responsible, with the list of source keys and their titles from `<project>/bundle/catalogue.md`.
A person who has checked a source records it as one line in `<project>/attestations.jsonl`:
`{"kind": "source", "target": "src01", "by": "<name>", "sha": "<sha256 of src01 in bundle/inventory.json>", "at": <unix time>}`.
Then rerun step 3 only.

## What to do on each exit code

- **0 pass**: report "research ready" with the report path. A person must still review the manuscript
  before publication; readiness is not approval.
- **1 fail**: report each `error` finding and route it as in step 2. Do not edit reports, the ledger or
  `attestations.jsonl` to change the verdict.
- **2 invalid**: a prerequisite report is malformed or the project layout is wrong. Rerun the gate that
  wrote that report, or fix the layout, then rerun. It is not a verdict on the manuscript.
- **3 blocked**: a required tool (pypdf or Pandoc) is missing, or a prerequisite gate was blocked. Not a
  verdict: report the tool named in the `error` finding and rerun after the environment is fixed.
- **4 error**: an operational failure. Retry once with a new `--report` path. If it fails again, stop and
  report the `error` findings.
