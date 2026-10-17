# MalaClaw + MrMaLiang v2 — greenfield design spec

Date: 2026-10-17
Source design: `greenfield-malaclaw-mrmaliang-design.md` (2026-10-16). This spec makes that design concrete. Where they differ, a **Decision** line records why.

Status: approved in brainstorming on 2026-10-17. Authorises building an **offline candidate** only. Live model calls, pushes and releases each need their own explicit authorisation.

## 0. Why v2

The legacy implementations put many host-managed model steps on every run: outline, per-claim judge, reviewer, scorer and repair loop. Run success is the product of per-step reliability, so many steps multiplied into many failures. v2 uses **one native writing session per job**, plain-code validation and export, and makes review/revision explicit optional jobs.

Legacy code is preserved, untouched, at tag `legacy-final` (branch `legacy/wip-2026-10`) in both repos. v2 lives on orphan branch `main-v2`. Ignored legacy build output was moved to `../legacy-ignored/`.

## 1. Product and scope

MrMaLiang turns supplied sources or a pinned git repository into an editable, source-grounded Markdown manuscript. MalaClaw makes that work persistent, observable, bounded and resumable.

In scope:

- Local CLI on macOS/Linux, Python ≥ 3.12, installed with `uv tool install`.
- Several **independent runs in parallel**, each with **exactly one** worker. Concurrency is capped by `max_workers` (default 3).
- Inputs: `.md`, `.txt`, `.pdf` (via `pypdf`), and a local git repo pinned to a commit.
- One native adapter: Claude Code CLI, qualified against the installed build (2.1.302 at time of writing).
- Outputs: `manuscript.md`, `sources.md`, `delivery-report.md`. Optional HTML/PDF via pandoc (≥ 2.11, `--citeproc`, PDF engine xelatex or tectonic).
- Scientific-authoring layer (source design §10), specified in §10–§11 below. Includes source/bibliography identity, citation and claim-support ledger, rubric scorecard, host-rendered figures and tables, equation checks, readiness fields and the paper package.
- Three modes chosen at run creation: `draft`, `research`, `submission` (§11).

**Success definition:** the whole spec, including §10–§11, working from the installed application. The five-day window from the source design covers only the draft path + persistence milestones.

Out of scope: parallel agents inside a run, graph DSL, dashboard, web/browsing by the agent, running repository code or agent-written code, new experiments, formal proof verification, cloud scheduler, multi-tenant use.

**Hard constraints for the scientific layer:**
1. Plain code wherever possible. Structural checks are pure functions of files.
2. Model judgment happens only in the single research-review session, which writes a ledger. The host validates the ledger and computes coverage. Model-reported coverage is never trusted.
3. The agent never executes code. Assets are data + declarative specs rendered by host code.
4. Network identifier resolution is opt-in (`--resolve-identifiers`). The default is offline, and anything unchecked is labelled unresolved.

## 2. Repositories and packages

Both repos use orphan branch `main-v2`.

### MalaClaw — package `malaclaw` (stdlib only)

```
src/malaclaw/
  home.py        MALACLAW_HOME resolution (default ~/.malaclaw), directory layout
  store.py       SQLite (WAL, BEGIN IMMEDIATE) schema + all state transitions
  artifacts.py   content-addressed publication, verification, orphan scan
  procs.py       spawn in own process group, liveness (pid + start time), terminate
  adapters/
    base.py        Adapter protocol, Invocation, UsageReport
    script.py      deterministic command adapter (tests, non-model jobs)
    claude_code.py the one qualified native adapter + stream-json parser
  qualify.py     adapter qualification probes + qualification.json
  jobs.py        JobSpec, submit/run/status/cancel/resume, reconcile, admission
  cli.py         `malaclaw run|status|cancel|resume|artifacts|qualify|reconcile`
```

MalaClaw knows nothing about manuscripts, citations or science.

### MrMaLiang — package `mrmaliang` (depends on `malaclaw`, `pypdf`)

```
src/mrmaliang/
  sources.py     bundle preparation, extraction, catalogue, repo snapshot
  brief.py       brief/continuation brief rendering
  skills/        draft.md, review.md, revise.md
  validate.py    deterministic manuscript validation
  export.py      Markdown/sources/report exports, optional pandoc
  reviews.py     review status table (own SQLite table in the same db file)
  app.py         draft/review/revise/export/status orchestration
  cli.py         `maliang draft|review|revise|export|status|list`
```

MrMaLiang calls MalaClaw as a library (`malaclaw.jobs`). Both CLIs share `MALACLAW_HOME`.

Install: `uv tool install ./MrMaLiang`. `malaclaw` is a path dependency during development and a pinned git dependency for release. The acceptance install runs from a temp directory outside both checkouts.

## 3. MalaClaw data model

`$MALACLAW_HOME/`: `malaclaw.db`, `artifacts/<sha256>/`, `tmp/`, `attempts/<attempt_id>/`, `qualification.json`.

Tables:

- `budgets(id, token_limit, invocation_limit, created_at)` — limits may be NULL (unbounded).
- `runs(id, app, job_type, input_hash, spec_hash, spec_json, exec_status, artifact_status, reason, next_action, budget_id, current_fence, created_at, updated_at)`
- `attempts(id, run_id, seq, fence, pid, pid_start, adapter_id, adapter_version, session_id, workdir, started_at, ended_at, outcome, reason)`
- `usage(attempt_id, kind, value, known)` — kinds: `invocations`, `turns`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, `active_seconds`.
- `artifacts(sha256, run_id, attempt_id, kind, created_at)` — `kind` ∈ `partial`, `complete`, `rejected`, `input`.

Execution status: `queued | running | completed | interrupted | blocked | cancelled | failed`.
Artifact status: `none | partial | complete`.
Every run row carries `reason` (machine slug) and `next_action` (human sentence).

**Decision:** SQLite over plain files. Parallel runs share admission and budgets, which need atomic check-and-claim across processes.

## 4. Execution mechanics

### JobSpec

```python
JobSpec(app, job_type, version, inputs: dict[name, sha256], adapter: str,
        model: str | None, skill: str | None, prompt: str,
        workspace: WorkspacePlan,  # files to place read-only, files to seed into out/
        outputs: list[str], validator: Callable[[Path], Validation] | None,
        limits: Limits(wall_seconds=2400, token_limit=None), budget_id=None,
        reuse=True)
```

`spec_hash` is the sha256 of the canonical JSON of every field except the validator. The validator is identified by `validator_id`.

### Admission — one `BEGIN IMMEDIATE` transaction

1. Reuse: an existing `completed` run with equal `(job_type, input_hash, spec_hash)` and a verified artifact is returned. No spawn.
2. Count attempts with `outcome IS NULL` (running). If ≥ `max_workers`, the run becomes `queued` with reason `capacity`.
3. Budget: if any attempt in the budget has unknown usage, the run becomes `blocked`/`unknown_usage` unless `accept_unknown_usage`. If known tokens ≥ the limit, or invocations ≥ the limit, it becomes `blocked`/`budget_exhausted`. Budgets are never refilled automatically.
4. Adapter qualification check, which fails as `blocked`/`adapter_unqualified`.
5. Insert the attempt with `fence = runs.current_fence + 1`, update `current_fence`, set the run to `running`.

The spawn happens after commit. If the spawn fails, the attempt outcome is `spawn_refused` and the run becomes `failed`. A run is never left `running` without a process.

### Running

- Workdir `attempts/<id>/` contains `sources/` (read-only, chmod a-w), `out/` (writable), `brief.md`, `skill.md`.
- The worker is spawned with `start_new_session=True`. pid and process start time are recorded.
- While it runs, the host thread polls `out/` every 30 s (configurable). When files changed and were stable for 5 s, it publishes a `partial` artifact. Each publish is fenced.
- Wall limit leads to SIGTERM to the process group, then SIGKILL after 10 s. Outcome `timeout`, run `interrupted`.
- `cancel` does the same with outcome `cancelled`. It works from another process via the recorded pgid.
- On exit: parse usage, run the validator on `out/`. Valid output becomes a `complete` artifact and the run `completed`. Invalid output becomes a `rejected` artifact (the candidate is preserved), the run `failed`, reason `invalid_output`, with diagnostics.

### Publication (`artifacts.publish`)

1. Copy files to `tmp/<uuid>/`.
2. Compute the manifest (sorted relative path → sha256). The artifact sha256 is the hash of the manifest JSON, written to `manifest.json`.
3. `os.rename(tmp, artifacts/<sha>)`. If the target exists with the same sha, drop tmp (idempotent).
4. In one transaction: check `attempt.fence == run.current_fence`, else raise `StaleFence`. Insert the artifact row and update `artifact_status`.

`verify(sha)` re-hashes against the manifest. `scan_orphans()` lists artifact directories with no row, and stale `tmp/` entries.

### Reconcile

This runs at the start of every CLI command. For each attempt with `outcome IS NULL`: if the pid is dead or the pid start time differs, set outcome `lost`, run `interrupted`/`worker_lost`, and record usage seen so far as `known=0`. If the process is alive, leave it alone. A completed run whose artifact fails `verify` becomes `blocked`/`artifact_corrupt`.

### Resume

`resume(run_id, accept_unknown_usage=False)` goes through admission again with a new attempt and fence. `out/` is seeded from the latest `partial` or `rejected` artifact, plus a continuation note supplied by the app. Native session resume is not used in v2 unless qualification marks it supported and the app requests it. Resume is never automatic.

### Retries

None for model jobs. Deterministic operations (publish, export) are idempotent and safe to re-run.

## 5. Claude Code adapter

Command:

```
claude -p <prompt> --output-format stream-json --verbose
  [--model M]
  --allowedTools Read Glob Grep "Write(out/**)" "Edit(out/**)"
  --disallowedTools Bash WebFetch WebSearch Task NotebookEdit
  --permission-mode dontAsk
  --strict-mcp-config
  --setting-sources project      # workdir has no project settings → user hooks/settings not loaded
```

`--bare` is **not** used. It refuses OAuth/keychain auth, and the product must use the user's existing authorised account (checked against `claude --help`, 2.1.302).

cwd is the attempt workdir. Stdout goes to `events.jsonl`, stderr to `stderr.log`.

Stream parsing: the `system/init` event gives `session_id` and model. `assistant` events give per-message usage, accumulated as a provisional total. The `result` event gives `usage`, `num_turns`, `duration_ms`, `is_error`, `subtype`. With a `result` event, usage is `known=1`. Without one, the provisional total is stored `known=0`.

Error mapping (from the result/stderr text): authentication → `blocked`/`provider_auth`; rate limit/quota/overloaded → `blocked`/`provider_quota`; else `failed`/`worker_error`. Nothing falls back to another model or account.

Flags are **not trusted as written**. `malaclaw qualify --live` runs one small live job and checks the following:

1. Executable path, sha256 and `--version` are recorded.
2. Writing `out/probe.md` succeeds.
3. Writing `../escape.md` (outside `out/`) is refused, and the file does not exist afterwards.
4. Running Bash is refused.
5. A `result` event with usage and `session_id` arrives.
6. SIGTERM to the process group stops a second probe within 10 s.
7. User settings isolation: the init event lists no user hooks or MCP servers, and the probe session reports no user-memory instructions. Failing this marks the adapter `unverified_isolation`, a warning rather than a block, with the reason named.

Results go to `qualification.json`, keyed on `(path, sha256, version)`. Admission compares the current executable to the record. A mismatch or missing record means `blocked`/`adapter_unqualified`. If any probe fails, the adapter is marked unsupported, with the failing probe named.

**Decision:** filesystem write boundary = Claude Code permission rules + read-only `sources/` + post-run check that nothing outside `out/` changed in the workdir. This is not OS-level isolation, and qualification states that.

## 6. MrMaLiang writing path

### Prepare (no model)

`prepare_bundle(paths, repo=None) -> Bundle`:

- Keys `src01…` are assigned in sorted order. Each file is copied to `files/`.
- Text goes to `text/<key>.txt`. PDF pages are delimited `<<page N>>`. Markdown/txt are kept as-is, with `L` locators = line numbers.
- Repo: `git archive <commit> -- <paths>` is extracted to `repo/`. The key is `repo`. Locators are `path#Lx-y`. No repo code is executed.
- `catalogue.json` and `catalogue.md` hold key, title (first heading or filename), kind, pages or lines, extraction `ok|partial|failed`, and sha256.
- Every source failed or empty → `PreparationError` listing each file. No job is submitted.
- The bundle is published as an `input` artifact. Its sha is the draft job's input hash.

### Draft job

Brief: question, audience, manuscript type, target length, catalogue, citation rules, output contract. Skill `draft.md` covers the evidence → outline → complete draft early → cite → separate observation, interpretation and proposal → state gaps → save often. Output contract:

- `out/manuscript.md` (required)
- `out/completion.json` `{title, sections: [...], gaps: [...]}` (required)

Citation syntax is pandoc-native, so citeproc renders the bibliography: `[@src03, p. 12]`, `[@src03, pp. 12-14]`, `[@src03, ll. 40-55]`, `[@repo, src/x.py:10-30]`, `[@src03]`. Multiple citations: `[@src01, p. 3; @src04]`. Manuscript layout and labels are in §10.

### Validation (deterministic)

- Errors: manuscript missing/empty, completion.json missing or unparseable. These mean `invalid_output` and a rejected artifact.
- Problems, which make the manuscript **partial**: unknown citation key, page/line locator out of range, repo path not in snapshot, empty or placeholder sections (`TBD`, `TODO`, `[citation needed]`, `Lorem`), zero citations.

Partial manuscripts are still exported. The run itself is `completed`, and export labels the deliverable partial with diagnostics.

**Decision:** artifact-level `partial` (MalaClaw) means unfinished output. Manuscript-level partial (MrMaLiang) means finished output with validation problems. They are reported separately.

### Export (no model)

Into `$MALACLAW_HOME/exports/<run_id>/v<N>/`:

- `manuscript.md` with header: `> Unqualified draft — not reviewed for scientific accuracy.` and, if partial, `> Partial — see delivery-report.md.`
- `sources.md` (key, file, sha256, extraction status)
- `delivery-report.md` (status, validation problems, failed sources, usage with known/unknown, next actions)
- optional `manuscript.html` / `manuscript.pdf` via `pandoc`. Failure is recorded in the report.

Export never overwrites a previous version directory.

### Review job (optional, editorial)

A lightweight advisory editorial review. It is distinct from the scientific `research-review` job in §11, which produces the ledger, scorecard and readiness inputs.

Inputs: the exported manuscript snapshot + bundle. Output `out/review.md`. A row in `reviews(id, run_id, manuscript_sha, status, review_sha)` has status `pending|available|failed|stale`. Failure leaves the draft untouched.

### Revise job (optional)

Inputs: manuscript snapshot (seeded into `out/`), request text, optional review. Outputs `out/manuscript.md`, `out/changes.md`. Validation as in draft. Valid → new export version. Invalid → rejected artifact kept, original version stays current. Reviews of the previous version become `stale`.

## 7. Failure table → mechanism

| Failure | Outcome |
|---|---|
| Unqualified adapter | `blocked/adapter_unqualified` before spawn |
| Missing sources | `PreparationError` before submit |
| Quota/provider | `blocked/provider_quota`, partial kept, resume instructions |
| Unknown usage / uncertain worker | `interrupted/worker_lost`, usage `known=0`, admission blocked until accepted |
| Invalid citation | partial manuscript exported with diagnostics |
| Review failure | review `failed`, draft unchanged |
| Bad revision | rejected artifact kept, original current |
| PDF failure | Markdown delivered, failure in report |
| Crash during publish | orphan dir or stale tmp, never a completed row |

## 8. Testing

pytest, using the `script` adapter and a fake `claude` executable (a Python script emitting stream-json and writing files) for mechanics. Required tests:

- publish: idempotent, stale fence rejected, crash before commit → orphan, corrupt artifact → blocked
- admission: `max_workers` respected across processes, shared budget, unknown usage blocks
- accounting: missing `result` → unknown, turns ≠ invocations
- reconcile: dead pid → interrupted, alive pid untouched
- cancel and timeout kill the process group
- reuse of identical completed job
- resume seeds from partial and does not re-run completed jobs
- sources: empty bundle refused, pdf/md/repo extraction, locators
- validate: bad key, out-of-range locator, placeholders
- review failure keeps draft. Rejected revision keeps original. Review stale after revise.
- install test: `uv tool install` into a temp tool dir, run `maliang draft` with the fake claude from outside the checkouts.
- scientific layer: items have stable IDs across unrelated edits. Each plain-code check gets a pass fixture and a fail fixture. Ledger validation rejects unknown IDs and bad locators. Coverage counts are computed by the host. Readiness fields are independent. Package builds, and a PDF failure still delivers everything else.
- adversarial fixtures (fake claude + scripted ledger): fabricated citation key, unsupported central claim, missing full text, contradictory sources, invented chart data without provenance, inconsistent table totals, broken equation reference, stale review after revision. Each must end with research-ready = false for the right named reason, and the draft still delivered.

Fakes test mechanics only. They do not qualify the adapter or measure writing quality.

## 9. Live evaluation (requires separate authorisation)

1. `malaclaw qualify --live`
2. Plain-skill baseline: `claude -p` + `draft.md` on the same bundle
3. Three frozen cases: supplied literature, pinned codebase, incomplete/conflicting evidence
4. One deliberate interruption + resume

Record the five-day window start/end in `DECISION.md` and apply the source design's §7 end-of-window decision rules unchanged.

## 10. Manuscript format, assets and plain-code checks

### Layout of `out/` (also the package source)

```
manuscript.md            pandoc Markdown; labels {#sec:x} {#fig:x} {#tbl:x} {#eq:x}; refs @fig:x @tbl:x @eq:x @sec:x
assets/figures/<id>/     spec.json + data.csv + provenance.json            (quantitative)
                         figure.svg + spec.json {"kind":"conceptual"}       (conceptual, agent-written SVG)
assets/tables/<id>/      table.csv + spec.json + provenance.json
assets/symbols.json      {symbol: {definition, units, defined_in}}
assets/checks/<id>.json  declarative numeric spot checks for equation <id>
completion.json
```

Figures and tables go into the manuscript with `{{figure:<id>}}` / `{{table:<id>}}` on their own line. At export the host replaces them with the rendered image + caption + label, or a pipe table + caption + label. Equations are written inline as `$$ ... $$ {#eq:<id>}`.

### Figure spec (host-rendered, matplotlib, fixed kinds)

`spec.json`: `{kind: bar|line|scatter|histogram|errorbar|conceptual, title, caption, x: {column, label, units}, y: {column, label, units}, series?: column, error?: column, transformations: [string], discussed_in: [sec-id]}`. Labels and units are required for quantitative kinds. `render.py` writes `figure.svg` and `figure.png`. The renderer is the only code that runs, and it is host code.

`provenance.json`: `{rows: [{row_range|all, source_key, locator, note}], transformations: [...]}`. If provenance is missing or incomplete, the asset is marked **unaudited**: the caption gets a visible `[unaudited data]` suffix and the readiness report lists it. Conceptual figures get the caption suffix `[conceptual]` and can never satisfy an evidence requirement.

### Table spec

`spec.json`: `{caption, columns: [{name, units?, kind: number|text}], denominators?, aggregation?: [{type: sum|mean, of_rows|of_columns, equals_row|equals_column, tolerance}], qualitative: bool, discussed_in}`. Qualitative tables, meaning judgments and comparisons, are labelled as such. Provenance rules are the same as for figures.

### Source inventory (`inventory.json`, CSL-JSON-compatible)

Per key: `id, kind (document|pdf|repo|empirical|user-note), title, author[], issued, DOI|arXiv|URL, version|commit, original_path, sha256, extraction (ok|partial|failed), identity (unverified|user_verified|resolved|unresolvable), identity_source`. Sources of identity:

- The PDF/Markdown front matter heuristics give title only, and identity stays `unverified`.
- `--bib refs.bib`: entries matched to keys by an explicit `--bib-map` or by citekey = filename stem. Matched entries become `user_verified`.
- `--resolve-identifiers` is an opt-in network lookup (Crossref for DOI, arXiv API). It becomes `resolved` or `unresolvable`.
- Repo: `{url?, commit, paths}` with identity `resolved` (pinned software).
- `--results x.csv --results-meta m.json`: kind `empirical`. It is audited only if meta has `dataset, method, configuration, units`. Otherwise it is unaudited.

The bibliography is rendered from the inventory (CSL JSON → citeproc). A model never writes the bibliography.

### Manuscript inventory (`items.py`, pure)

`inventory(manuscript_dir) -> Items` with stable IDs and content hashes:

- `sec:<label|slug>`
- `s:<sec-id>:<hash8 of normalised sentence>` (a duplicate gets `~2` appended), so IDs survive unrelated edits
- `cite:<sentence-id>:<n>` for each citation occurrence, including captions and table cells
- `fig:<id>`, `tbl:<id>`, `eq:<id>`

Written to `items.json`.

### Plain-code checks (`checks/<name>.json`, per-item pass/fail + message)

- `citations`: unknown key, locator out of range (pages/lines/repo path+lines at pinned commit), duplicate identity (same DOI/sha), unused sources, missing title/author/year.
- `crossrefs`: undefined label references, defined but never referenced labels.
- `figures`: spec schema, data columns exist, labels/units, render success, PNG non-empty and ≥ 300 px, provenance status.
- `tables`: schema, aggregation checks within tolerance, units present, provenance status.
- `equations`: `pandoc -t html --mathml` renders without warnings, label resolves, every symbol token (single letters + `\greek`, sub/superscripts stripped) appears in `symbols.json`, numeric spot checks via a safe AST arithmetic evaluator (`+ - * / ** ( )`, numbers, declared variables, `sqrt log exp sin cos`). Dimensional analysis is recorded as `not_assessed`.
- `codebase`: every `@repo` locator exists at the pinned commit.

None of these delete or block the draft. They feed readiness (§11).

## 11. Modes, research review, readiness, package

### Modes

`maliang draft --mode draft|research|submission` is a fixed sequence of jobs with no loop:

- `draft`: prepare → draft → checks → export.
- `research`: draft + one research-review job under its own declared `--review-budget` (tokens and wall time).
- `submission`: research + package.

The draft is exported before the review starts. Review failure never revokes it.

### Research-review job

One Claude Code session, skill `research-review.md`. Read-only inputs: manuscript snapshot, bundle, inventory, `items.json`, `rubric.json` (versioned, hash recorded), `checks/*.json`, rendered figure PNGs (inspected visually with the Read tool). Outputs:

- `review/ledger.jsonl`: `{item_id, category: citation-support|claim|figure|table|equation|codebase|empirical, verdict: supported|partly_supported|contradicted|insufficient_evidence|not_assessed, claim_type: attributed|code_observation|interpretation|proposed, central: bool, evidence: [{source_key, locator}], explanation, severity: critical|major|minor|none}`
- `review/scorecard.json`: `{rubric_id, rubric_sha, dimensions: {name: {score, scale, reasons: [..], finding_ids: [..]}}}`. Dimensions: source_provenance, citation_support_coverage, methodological_clarity, reasoning, limitations, presentation, reproducibility. A dimension may be `not_applicable`. There is no overall score.
- `review/report.md`.

Host validation and coverage:

- Rows with an unknown `item_id`, bad enum or locator out of range are rejected and listed.
- The reviewer may mark uncited sentences as claims by `s:` ID.
- **Checkable claims** = every sentence with a citation occurrence + every sentence the reviewer marked `central`.
- Per category: `inventoried, inspected, unresolved (contradicted|insufficient_evidence|partly), not_assessed`. A selective review is labelled `selective`.
- A budget or time stop leaves partial coverage with the exact remaining IDs.
- `maliang research-review <run> --continue` is a new, explicitly authorised invocation given only the remaining IDs. Its ledger rows merge into the same ledger.

### Dependency-based reuse

Each accepted ledger row records `deps = {item_hash, source_shas, asset_sha?, rubric_sha}`. After a revision, rows whose deps are all unchanged carry over to the new version. Others become `not_assessed` with `stale: true`. This is pure code in `reuse.py`.

### Readiness (`readiness.json`, pure code, independent fields)

| Field | Pass condition |
|---|---|
| `manuscript_complete` | validation has no problems |
| `citation_identity` | every occurrence resolves; every cited source identity ∈ {resolved, user_verified} |
| `support_coverage` | every checkable claim has a verdict ≠ not_assessed |
| `unresolved_findings` | no `critical` finding; no `central` claim contradicted or insufficient_evidence |
| `asset_checks` | all figure/table/equation/codebase checks pass; no unaudited quantitative asset |
| `package_build` | package built; no missing refs/labels/assets |

`research_ready` = all fields pass. Each field carries a reason and item IDs. Scores are always shown as advisory. **No score threshold participates in readiness** until calibration is documented.

### Calibration

`rubric.json` (versioned) + `maliang calibrate <human-ledger.jsonl> --against <run>` reports per-category agreement and a confusion matrix. Human labels are user work. This builds the tool and format.

### Paper package

`maliang package <run> [--version N]` → `exports/<run>/v<N>/package/`: `manuscript.md` (figures and tables inserted), `references.json`, `refs.bib`, `assets/` (svg, png, data, provenance), `manuscript.pdf` (pandoc `--citeproc`, engine detected: xelatex → tectonic), `review/`, `readiness.json`, `build-report.md` (missing refs/labels/assets, pandoc warnings, engine). Every file is bound to one manuscript sha recorded in `package.json`. A PDF failure still delivers everything else and is recorded.

### Dependencies

`mrmaliang`: `malaclaw`, `pypdf`, `matplotlib`. Optional external tools: `pandoc ≥ 2.11`, xelatex or tectonic, checked by `maliang doctor`.
