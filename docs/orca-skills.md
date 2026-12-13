# Research skills for Orca agents

MrMaLiang ships six role skills in `skills/`. An Orca agent loads them to write and check a source-grounded
manuscript through the standalone `mrmaliang` CLI. The skills need only the base package
(installed without the `native` extra) and Pandoc on `PATH`. They do not need
MalaClaw, the native `maliang` command or any job store.

## Who does what

MrMaLiang provides deterministic tools: the CLI verbs, their JSON reports, and the templates and rubric the
skills carry. It makes no model calls. Orca provides everything around them: the author and reviewer
sessions, retries, resumption, memory and scheduling. A skill tells its agent which verb to run, with which
paths, and what each outcome means. The agent decides nothing about readiness itself.

## The skills

| Skill | Role | Verbs it runs |
|---|---|---|
| `research-evidence` | any | `doctor`, `prepare-sources` (producers), `validate-bundle` (gate) |
| `research-draft` | author | `validate-manuscript`, `validate-assets` (gates) |
| `research-review` | reviewer | `validate-claims` (gate) |
| `research-revise` | author | `validate-manuscript`, `validate-assets` (gates) |
| `research-readiness` | any | the four gates above, then `validate-readiness` (gate) |
| `research-package` | any | `render` (producer); `package` is declared but not implemented, so the skill stops |

Each skill lists its verbs in a table that `tests/test_skills.py` checks against
`src/mrmaliang/contract/validators.json`: every verb exists, its gate and implemented flags match, and every
command in the skill uses the manifest's flags.

## A typical run

1. `research-evidence` freezes the user's files into `<project>/bundle/` and checks it.
2. An author session follows `research-draft` and writes `<project>/manuscript.md`.
3. A separate reviewer session follows `research-review`. It lists the obligations by running
   `validate-claims` on an empty ledger, writes one ledger row per obligation in `<project>/claims.jsonl`, and
   reruns the gate until every obligation is covered. It writes rows only for obligations the gate emits
   (sentences and citations); its checks of figures, tables and equations go in the advisory report, and
   `validate-assets` stays the technical gate for assets.
4. If a gate fails, the author follows `research-revise`. A revised manuscript needs a fresh review; the
   reviewer first moves the old ledger to an unused path in the run directory of the `validate-claims`
   report it handed to the author. The
   loop ends when the gates pass, or stops and goes to a person when a gate fails again with none of its
   findings fixed. There is no fixed number of rounds; retries belong to the runner.
5. `research-readiness` reruns the four gates, reruns each accepted pass with its `<project>/reports/` path as `--report` (the
   CLI writes it; nothing is copied), and runs
   `validate-readiness`. Until
   a person attests each cited source's identity, readiness fails on `readiness.citation_identity`. Agents
   never create or edit the trust files (`attestations.jsonl`, `resolutions.json`), not even for a person.
6. `research-package` renders an HTML (and, with a PDF engine, PDF) preview. It reports a partial delivery
   as partial; advisory warnings such as `render.cross-references` do not make it partial. It does not
   package, because `package` is not implemented.

## Reading outcomes

Every normal run writes one JSON report. Each run gets a new run directory for its report; an agent never
deletes or overwrites anything at a report path before a run, and leaves collisions to the CLI's own checks.
An agent trusts a report only if the run ended within the verb's `timeout_seconds`, the report validates
against the report schema, names the verb that ran in `operation`, and its `status` matches the exit code.
Anything else, including a missing report, is `error`.

| Exit | Status | What the agent does |
|---|---|---|
| 0 | `pass` | Continue. A pass holds only for the input digests in the report. |
| 1 | `fail` | A verdict on the manuscript: route the `error` findings to the author or reviewer. |
| 2 | `invalid` | Fix the invocation or input and rerun. Not a verdict. |
| 3 | `blocked` | The environment lacks a tool. Change nothing; report the tool. Not a verdict. |
| 4 | `error` | Operational failure. Do not use that output directory, even if a publish left files there. Report and stop; the runner decides whether to run again with a new run directory. |

Only gates (`gate: true` in the manifest) can pass a deliverable. Producer success (`prepare-sources`,
`render`, `doctor`) is never a validation pass, and `delivery: partial` is reported as partial. The CLI's
`network: false` means MrMaLiang makes no network calls itself; it is not a sandbox, so the agent's
execution environment should enforce egress if it matters.

## Human attestation needs a runner boundary

The CLI accepts any attestation record that names a source and matches its digest; it checks no signature
or identity. The skills forbid agents from writing the trust files, but that is an instruction, not
enforcement. For a strict human guarantee, the runner must let a trusted actor write the trust files into a
protected copy of the project that the agent can read but cannot write or replace, and run
`validate-readiness` on that copy. This boundary belongs to the runner; the CLI contract does not change.

## Offline rehearsal

`scripts/offline_skill_rehearsal.py` walks the whole flow above with a deterministic fake model. Canned
author and reviewer outputs come from `tests/fixtures/rehearsal/`, and the script invokes only the
`mrmaliang` CLI. A seeded bad draft fails `validate-manuscript` and `validate-claims`. After the revision both
pass. Readiness fails until a sandboxed, digest-bound record is added (a test input standing in for the
person), then passes. `render` runs with a tool record (`MRMALIANG_HOME`) whose `pdf_engine` is null, so it is
always an HTML-only pass with `delivery: partial`. Running `validate-manuscript` without Pandoc on `PATH` is blocked (exit 3).
Every report goes to a fresh run directory and is checked against the report schema. The seeded draft, the
first review, the first readiness run and the blocked run must carry exactly their expected error findings;
the obligation-discovery runs are checked by the set of obligations they list.

```bash
python -I scripts/offline_skill_rehearsal.py --cli "$(command -v mrmaliang)" --transcript rehearsal.json
```

Run it with the Python of the environment the CLI is installed in. It looks for MalaClaw with
`importlib.util.find_spec`, which runs none of its code, and refuses to run where MalaClaw is found unless `--block-malaclaw` is given, which hides MalaClaw from every CLI run. CI runs it in the
`standalone` job, which installs MrMaLiang without MalaClaw. The test suite runs it with
`--block-malaclaw` (`tests/test_offline_rehearsal.py`).
