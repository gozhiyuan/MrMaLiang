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
2. Rerun the four prerequisite gates so their reports describe the current files. Run each command in its
   own new run directory `<run>` (see Reading a report):

   ```bash
   mrmaliang validate-bundle --bundle <project>/bundle --report <run>/validate-bundle.json
   mrmaliang validate-manuscript --manuscript <project>/manuscript.md --bundle <project>/bundle --report <run>/validate-manuscript.json
   mrmaliang validate-claims --manuscript <project>/manuscript.md --claims <project>/claims.jsonl --bundle <project>/bundle --report <run>/validate-claims.json
   mrmaliang validate-assets --manuscript <project>/manuscript.md --assets <project>/assets --report <run>/validate-assets.json
   ```

   Check each report as described under Reading a report. If any of them does not pass, stop and route it:
   manuscript and asset failures to research-revise, claims failures to research-review (coverage) or
   research-revise (verdicts), blocked runs to the environment.
3. If `<project>/reports/` does not exist yet (a fresh project), create it as a plain directory. **Promote**
   each accepted `pass` to the exact path the readiness gate reads by rerunning the same gate with
   that path as `--report`, so the CLI's own checked writer writes it. **Never copy, move or link a report
   into `<project>/reports/`**, and never write there yourself: a copy can follow a symlink or a hard link
   and overwrite an input, while the CLI refuses such a path.

   ```bash
   mrmaliang validate-bundle --bundle <project>/bundle --report <project>/reports/validate-bundle.json
   mrmaliang validate-manuscript --manuscript <project>/manuscript.md --bundle <project>/bundle --report <project>/reports/validate-manuscript.json
   mrmaliang validate-claims --manuscript <project>/manuscript.md --claims <project>/claims.jsonl --bundle <project>/bundle --report <project>/reports/validate-claims.json
   mrmaliang validate-assets --manuscript <project>/manuscript.md --assets <project>/assets --report <project>/reports/validate-assets.json
   ```

   Before these reruns, check that `<project>/reports/` is a plain directory, never a symlink (inspect it
   without following links, for example `test -d <project>/reports && test ! -L <project>/reports`). If it is
   a symlink or anything else, report that and stop without promoting.

   Check each rerun like any report, and check that it has the same `status`, findings and `inputs` digests as
   the accepted run in step 2 (the gates are deterministic). If a rerun differs, or the CLI refuses the path
   (exit 2 and no report, with the reason on stderr), report that and stop. Do not fall back to copying.
4. Run the readiness gate:

   ```bash
   mrmaliang validate-readiness --project <project> --report <run>/validate-readiness.json
   ```

## Reading the readiness report

Give every run a fresh report path that does not exist yet: create a new run directory `<run>` under
`<runs>/` for each CLI run (for example `<runs>/0007/`) and never reuse one. **Never delete, move or overwrite
anything at a report path before a run**: the CLI checks the path against its inputs and outputs and refuses
a collision itself (exit 2, nothing written). Accept a result only when all of these hold; otherwise treat the
run as **error**:

- the process exited on its own within the verb's `timeout_seconds` in `validators.json` (a timeout or a
  signal is an error) with an exit code from 0 to 4;
- the report exists at the path you passed, parses as JSON, and validates against
  `schemas/validator-report.schema.json` (the path is relative to `validators.json`);
- its `operation` is the verb you ran (for example `mrmaliang.validate-bundle`), and its `status` matches the
  exit code: 0 `pass`, 1 `fail`, 2 `invalid`, 3 `blocked`, 4 `error`.

`validators.json` and `schemas/` ship inside the installed package, in `mrmaliang/contract/` (in a source
checkout: `src/mrmaliang/contract/validators.json`). Find the directory with the Python that runs the CLI:
`python -c 'import importlib.resources as r; print(r.files("mrmaliang") / "contract")'`. Read both files as data.

A missing or malformed report is an error, never a pass. When no report was written (the CLI refuses a
report path that is, or lies inside, an input or `--out`, and then writes nothing), read the reason on stderr.

Then read the findings. The findings:

- `readiness.validate-bundle`, `-manuscript`, `-claims`, `-assets`: whether each prerequisite report exists,
  passed and matches the current input digests. `Stale gate report` means a file changed after that gate
  ran: rerun steps 2 and 3.
- `readiness.manuscript_complete`, `readiness.citation_identity`, `readiness.review_coverage`,
  `readiness.review_findings`, `readiness.asset_checks`: the project-level checks; an `error` message lists
  the items at fault.

`readiness.citation_identity` fails with `unverified source identity` until a person confirms that each
cited source really is the work it claims to be. **You must never confirm a source's identity yourself.**
Ask the person responsible, with the list of source keys and their titles from `<project>/bundle/catalogue.md`,
then rerun step 4 only after they say they are done.

**Never create, edit, copy or delete the trust files** `<project>/attestations.jsonl` and
`<project>/resolutions.json`, not even on a person's behalf, with their wording, or because they asked you
to type it for them. Only the person writes them, outside your session.

The CLI only checks that a record names the source and matches its digest: it verifies no signature and no
identity. So the human guarantee holds only if your runner protects these files. For a strict guarantee the
runner must let a trusted actor (the person, or a tool acting only for them) write the trust files into a
protected copy of the project that the agent can read but not write or replace, and run
`validate-readiness` on that copy. Without such a boundary, a readiness pass shows only that digest-matched
records were present, not that a person made them.

## What to do on each exit code

- **0 pass**: report "research ready" with the report path. A person must still review the manuscript
  before publication; readiness is not approval.
- **1 fail**: report each `error` finding and route it as in step 2; `readiness.citation_identity` goes to
  the responsible person (see above), never to an agent. Do not edit reports, the ledger or
  `attestations.jsonl` to change the verdict.
- **2 invalid**: a prerequisite report is malformed or the project layout is wrong. Rerun the gate that
  wrote that report, or fix the layout, then rerun. It is not a verdict on the manuscript.
- **3 blocked**: a required tool (pypdf or Pandoc) is missing, or a prerequisite gate was blocked. Not a
  verdict: report the tool named in the `error` finding and stop.
- **4 error**: an operational failure. Report the `error` findings and stop; the runner decides
  whether to run it again, with a new run directory.
