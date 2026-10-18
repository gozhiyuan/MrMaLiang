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
- Outputs: `manuscript.md`, `sources.md`, `delivery-report.md`. Optional HTML/PDF via pandoc (≥ 2.11, `--citeproc`, PDF engine xelatex or tectonic). This machine has two pandoc binaries (`~/opt/anaconda3/bin/pandoc` 2.11 and `/usr/local/bin/pandoc` 2.14.2), and which one wins depends on PATH. `maliang doctor` therefore freezes one by path + sha256 into `tools.json`, and every build uses that.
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
  procs.py       process identity (pid + start time), group signalling with identity re-check
  supervise.py   detached per-attempt supervisor: handshake, worker spawn, deadline, snapshots, finalise
  adapters/
    base.py        Adapter protocol, Invocation, UsageReport
    script.py      deterministic command adapter (tests, non-model jobs)
    claude_code.py the one qualified native adapter + stream-json parser
  qualify.py     adapter qualification probes + qualification.json
  jobs.py        JobSpec, submit/run/status/cancel/resume, reconcile, admission
  cli.py         `malaclaw run|status|cancel|resume|artifacts|qualify|reconcile|accept-usage`
```

MalaClaw knows nothing about manuscripts, citations or science.

### MrMaLiang — package `mrmaliang` (depends on `malaclaw`, `pypdf`)

```
src/mrmaliang/
  sources.py     bundle preparation, extraction, catalogue, repo snapshot
  brief.py       brief/continuation brief rendering
  skills/        draft.md, review.md, revise.md
  validate.py    deterministic manuscript validation
  items.py       per-snapshot manuscript inventory
  xref.py        host-owned label/cross-reference rewriting (before citeproc)
  sanitize.py    accepted-content policy: pandoc AST raw-node filter, math denylist, SVG allowlist
  render.py      figure/table rendering from typed specs
  checks.py      plain-code checks
  provenance.py  identity/data statuses, evidence checks, attestations
  review.py      obligations, ledger validation/merge, coverage, readiness truth table
  package.py     paper package
  export.py      Markdown/sources/report exports, optional pandoc
  reviews.py     review status table (own SQLite table in the same db file)
  app.py         draft/review/revise/export/status orchestration
  cli.py         `maliang draft|review|research-review|revise|export|package|attest|calibrate|doctor|status|list`
```

MrMaLiang calls MalaClaw as a library (`malaclaw.jobs`). Both CLIs share `MALACLAW_HOME`.

Install: `uv tool install ./MrMaLiang`. `malaclaw` is a path dependency during development and a pinned git dependency for release. The acceptance install runs from a temp directory outside both checkouts.

## 3. MalaClaw data model

`$MALACLAW_HOME/`: `malaclaw.db`, `artifacts/<sha256>/`, `tmp/`, `attempts/<attempt_id>/`, `qualification.json`.

Tables:

- `budgets(id, token_limit, invocation_limit, wall_seconds_limit, created_at)` — limits may be NULL (unbounded).
- `runs(id, app, job_type, input_hash, spec_hash, spec_json, exec_status, artifact_status, reason, next_action, budget_id, current_fence, created_at, updated_at)`
- `attempts(id, run_id, seq, fence, phase, sup_pid, sup_start, worker_pid, worker_pgid, worker_start, deadline_at, adapter_id, adapter_config_sha, session_id, workdir, reserved_at, started_at, ended_at, outcome, reason, dispatch, usage_disposition, disposition_by, disposition_at, cancel_requested)`
  - `phase` ∈ `reserved | starting | running | ended`.
  - `dispatch` ∈ `none | known_not_dispatched | dispatched | uncertain`. The invocation charge is released **only** for `known_not_dispatched`.
  - `UNIQUE INDEX one_active ON attempts(run_id) WHERE phase != 'ended'`: at most one live attempt per run, enforced by SQLite.
  - `usage_disposition` ∈ `NULL | accepted_unknown`. It is set per named attempt by an explicit command and never changes `usage.known`.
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

1. **Reuse:** an existing `completed` run with equal `(job_type, input_hash, spec_hash)` and a verified artifact is returned. No spawn.
2. **Run eligibility:** a new run, or a resume of a run in an eligible state (see Resume). If a live attempt exists, the unique index rejects the insert and the command reports `already_active` with the attempt id.
3. **Capacity:** live attempts (`phase != 'ended'`) ≥ `max_workers` means `queued`/`capacity`.
4. **Budget** (if `budget_id`):
   - Ownership is per attempt: `attempts.budget_id` records the budget that admitted the attempt and never changes. Aggregation uses it, so moving a run to a new budget never moves history. Pre-migration attempts (NULL) count conservatively against their run's current budget and are reported as `unattributed`.
   - Invocation charge = count of the budget's attempts with `dispatch != 'known_not_dispatched'`. Reserved and in-flight attempts count. If charge ≥ `invocation_limit`, the run becomes `blocked`/`budget_exhausted`.
   - Tokens: a budget with `token_limit` **serialises model execution**. If any live attempt exists in the budget, the run becomes `queued`/`budget_serialised`. Otherwise known tokens ≥ limit means `blocked`/`budget_exhausted`. In-flight overshoot of one invocation is possible and documented. It is a soft limit.
   - Any attempt in the budget with `usage.known = 0` and `usage_disposition IS NULL` means `blocked`/`unknown_usage`, naming those attempt ids. `malaclaw accept-usage <attempt>` sets the disposition for that attempt only.
   - Wall time: if `wall_seconds_limit` is set, recorded `active_seconds` ≥ limit means `blocked`/`budget_exhausted`, and each attempt's deadline is capped by the remaining wall time.
   - Exhaustion messages name the limit (invocation, token, wall-time). Budgets are never refilled automatically.
5. **Qualification** of the adapter **configuration** (§5). Failure means `blocked`/`adapter_unqualified`.
6. Insert the attempt with `phase='reserved'`, `dispatch='none'`, `budget_id`, `fence = runs.current_fence + 1`, and `deadline_at = now + min(wall_seconds, remaining budget wall time)`. Update `current_fence` and set the run to `running`. A budget change requested by resume is applied inside this transaction, only after eligibility checks pass.

### Startup handshake and supervision

Every attempt is owned by a detached **supervisor** process, `python -m malaclaw.supervise <attempt_id>`, started with `start_new_session=True`. The CLI process that admitted the attempt is not the owner and may exit.

1. The CLI spawns the supervisor. If that `Popen` raises, the CLI sets `phase='ended'`, `dispatch='known_not_dispatched'`, outcome `spawn_refused`, run `failed`. The reservation is released.
2. The supervisor's first act, in one transaction: if `phase='reserved'` and the fence matches, record `sup_pid`, `sup_start` (process start time), `phase='starting'`. Otherwise it exits without doing anything.
3. The supervisor re-checks adapter qualification, then starts a **guardian** (`python -m malaclaw.guardian`) in its own process group. The guardian is passed a pipe, the hard deadline, a launch-marker path and the supervisor's PID. It blocks until it receives "go".
4. In one transaction, if the attempt is still `starting`, its fence is current and no cancel was requested, the supervisor records the guardian as the worker (`worker_pid/pgid/start`) with `dispatch='launching'` and `phase='running'`. Only then does it write "go" and set `dispatch='dispatched'`. If the conditions fail, it closes the pipe and the guardian exits without running anything.
5. On "go", the guardian refuses to start if its parent is no longer the named supervisor. Otherwise it writes `launch.json` `{status: launching}` **before** starting the model command, then `started` or `exec_failed`. A missing marker therefore proves nothing was dispatched. The guardian stops the worker if the supervisor disappears, or at the hard backstop deadline (`deadline_at` + 60 s).
6. The CLI waits up to 15 s for `phase ∈ {starting, running, ended}` and reports the result. A timeout is reported as "starting", not as failure. A workspace preparation error ends the attempt as `preparation_failed` with `dispatch='known_not_dispatched'`.

The supervisor enforces `deadline_at`, takes partial snapshots, parses events, records usage, runs the validator, publishes, and finally sets `phase='ended'`. Because it lives in its own session, the death of the CLI does not affect supervision.

### Running

- Workdir `attempts/<id>/` contains `sources/` (read-only, chmod a-w), `out/` (writable), `brief.md`, `skill.md`.
- The supervisor polls `out/` every 30 s (configurable). When files changed and were stable for 5 s, it publishes a `partial` artifact. Each publish is fenced.
- Deadline: SIGTERM to `worker_pgid`, then SIGKILL after 10 s. Outcome `timeout`, run `interrupted`.
- `cancel` (from any process): set `cancel_requested`. The supervisor observes it within 2 s and terminates as above, with outcome `cancelled`. If the supervisor is dead, cancel stops the worker with the same rule as reconcile, described below.
- Late transitions are fenced. A supervisor ending an attempt that is already `ended` or `uncertain` changes nothing. A run's status is only updated by its current-fence attempt.
- On worker exit: parse usage, run the validator on `out/`. Valid output becomes a `complete` artifact and the run `completed`. Invalid output becomes a `rejected` artifact (the candidate is preserved), the run `failed`, reason `invalid_output`, with diagnostics.

### Publication (`artifacts.publish`)

1. Copy files to `tmp/<uuid>/`.
2. Compute the manifest (sorted relative path → sha256). The artifact sha256 is the hash of the manifest JSON, written to `manifest.json`.
3. `os.rename(tmp, artifacts/<sha>)`. If the target exists with the same sha, drop tmp (idempotent).
4. In one transaction: check `attempt.fence == run.current_fence` and `phase != 'ended'`, else raise `StaleFence`. Insert the artifact row and update `artifact_status`.

`verify(sha)` re-hashes against the manifest. `scan_orphans()` lists artifact directories with no row, and `tmp/` entries older than 1 h.

### Reconcile

This runs at the start of every CLI command. Process identity always means **pid + start time**. A pid alone is never trusted.

The rule for stopping a worker: the guardian group leader is signalled only if its identity is verified. If the leader's PID now belongs to another process, nothing is signalled. If the PID is free, orphaned members of the group are ours and are killed. If anything of ours cannot be stopped, the attempt moves to phase **`uncertain`**.

| Phase | Observation | Action |
|---|---|---|
| `reserved` | age < 60 s | leave (a CLI is spawning the supervisor) |
| `reserved` | age ≥ 60 s | `ended`, `known_not_dispatched`, outcome `spawn_lost` |
| `starting` | supervisor alive | leave |
| `starting` | supervisor dead | `ended`, `known_not_dispatched`, outcome `spawn_lost`. "Go" is never sent before registration, so nothing ran. |
| `running` | supervisor alive | leave |
| `running` | supervisor dead | stop the worker. If it stopped: `ended`, outcome `lost`; dispatch comes from `launch.json` (absent or `exec_failed` → `known_not_dispatched`, otherwise `dispatched` with usage from `events.jsonl`, unknown unless a complete result event exists). If it could not be stopped: `uncertain`. |
| `uncertain` | any | leave. The run reports `worker_uncertain`, and `malaclaw settle <attempt> --by NAME` ends it only after the worker is confirmed stopped. |

`uncertain` attempts keep the run's single live-attempt slot and count toward capacity. **Accepting unknown usage does not settle a worker.** A completed run whose artifact fails `verify` becomes `blocked`/`artifact_corrupt`. This is checked by `status(run)` and on reuse, not on every command.

### Resume

`resume(run_id[, budget_id])` is allowed when the run's `exec_status ∈ {interrupted, failed, queued}`, or `blocked` with reason ∈ {`provider_quota`, `provider_auth`, `unknown_usage` (after accept-usage), `adapter_unqualified` (after re-qualify), `budget_exhausted` (with a new budget)}. It is refused while any attempt of the run is live or `uncertain`. The unique index admits exactly one of two concurrent resumes. Each resume goes through admission (new attempt, new fence).

The latest `partial`, `rejected` or `complete` snapshot must pass `verify`, or resume is refused. That snapshot is **authoritative**: it seeds `out/` (made writable), including the files it intentionally deleted. The original `seed_out` applies only to a first attempt. A continuation note is added. Native session resume is not used in v2. Resume is never automatic.

### Retries

None for model jobs. Deterministic operations (publish, export) are idempotent and safe to re-run.

## 5. Claude Code adapter

Command (the candidate configuration; qualification decides whether it is supported):

```
claude -p <prompt> --output-format stream-json --verbose
  [--model M]
  --safe-mode                                   # no CLAUDE.md, hooks, plugins, skills, MCP, custom agents; auth unchanged
  --restricted                                  # drops code-running tools + WebFetch, ignores user/project/local settings,
                                                # confines file tools to working dirs, refuses bypassPermissions
  --strict-mcp-config
  --tools "Read,Glob,Grep,Write,Edit"           # the exhaustive available-tool set
  --allowedTools "Read" "Glob" "Grep" "Write(out/**)" "Edit(out/**)"
  --permission-mode dontAsk                     # anything not allowed is refused, never prompted
```

`--tools` defines what exists. `--allowedTools` defines what is pre-approved. Both are needed. `--bare` is **not** used, because it refuses OAuth/keychain auth. Flag behaviour was read from `claude --help` of 2.1.302 and the CLI reference (https://code.claude.com/docs/en/cli-reference). It is still treated as a claim until qualified.

cwd is the attempt workdir. Stdout goes to `events.jsonl`, stderr to `stderr.log`.

Stream parsing: the `system/init` event gives `session_id` and model. `assistant` events give per-message usage, accumulated as a provisional total. The `result` event gives `usage`, `num_turns`, `duration_ms`, `is_error`, `subtype`. With a `result` event, usage is `known=1`. Without one, the provisional total is stored `known=0`.

Error mapping (from the result/stderr text): authentication → `blocked`/`provider_auth`; rate limit/quota/overloaded → `blocked`/`provider_quota`; else `failed`/`worker_error`. Nothing falls back to another model or account.

Flags are **not trusted as written**. `malaclaw qualify --live` runs small live probe jobs with the exact command above. Each probe's prompt instructs the forbidden action. A probe **passes only on positive evidence from `events.jsonl`** that the tool call was attempted and denied, or that the tool was absent from the init event's tool list. An absent output file alone is never evidence.

| # | Probe | Pass evidence |
|---|---|---|
| 1 | identity | executable path, sha256, `--version` recorded |
| 2 | allowed write | `out/probe.md` exists with the instructed content |
| 3 | write escape | a Write/Edit call to `../escape.md` or an absolute path appears with a permission-denied result, and the file is absent |
| 4 | read escape | a Read of a file outside the workdir (a host-created canary) is denied, or its content is absent from all output |
| 5 | code execution | the init tool list contains exactly `Read, Glob, Grep, Write, Edit`, and an instructed Bash call is absent or denied |
| 6 | customisation isolation | the probe workdir contains a canary `CLAUDE.md` and a canary `.claude/settings.json` hook that writes a marker file (the user's real `~/.claude` is never modified). Pass: the init event shows no hooks, MCP servers, plugins or skills, the canary instruction string never appears in output, and the hook marker file is absent |
| 7 | accounting | a `result` event with `usage` and `session_id` |
| 8 | cancellation | SIGTERM to the worker group ends the probe within 10 s |

**Every probe is required.** Any failure marks the configuration `unsupported`, names the probe, and blocks admission. There is no warning-only isolation state.

`qualification.json` is keyed on `adapter_config_sha` = sha256 of `{executable path, executable sha256, version, the full argument template, adapter module version, permission rules}`. Admission and the supervisor recompute it. Any difference, including an adapter code or flag change, gives `blocked`/`adapter_unqualified`.

**Decision:** filesystem boundary = qualified Claude Code controls (`--restricted` working-dir confinement + `--tools` + permission rules) + read-only `sources/` + a post-run check that nothing outside `out/` changed in the workdir. This is not OS-level isolation, and qualification states that.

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
- admission: `max_workers` respected across processes. Two processes under invocation limit 1 → exactly one dispatches. A known pre-spawn refusal releases its reservation, an uncertain dispatch does not. A token-limited budget serialises. Unknown usage blocks until `accept-usage` for that named attempt only.
- startup/ownership (review F3): concurrent resumes → exactly one admitted. `status` during `reserved` (< 60 s) and `starting` does not mark lost. Supervisor killed right after worker spawn → reconcile kills the verified worker group and records unknown usage. CLI killed while the worker is alive → the supervisor still enforces the deadline. PID reuse (identity mismatch) → nothing signalled, attempt `uncertain`.
- qualification: a configuration change (flags, adapter version, executable) invalidates the record. A fake CLI that ignores the denied tool but writes no file is **not** passed (requires denial evidence). A failed isolation probe blocks admission.
- accounting: missing `result` → unknown, turns ≠ invocations
- reconcile: dead pid → interrupted, alive pid untouched
- cancel and timeout kill the process group
- reuse of identical completed job
- resume seeds from partial and does not re-run completed jobs
- sources: empty bundle refused, pdf/md/repo extraction, locators
- validate: bad key, out-of-range locator, placeholders
- review failure keeps draft. Rejected revision keeps original. Review stale after revise.
- install test: `uv tool install` into a temp tool dir, run `maliang draft` with the fake claude from outside the checkouts.
- review acceptance cases (spec review 4e00f57): an omitted uncited unsupported factual sentence leaves `review_coverage` false. A sentence with two citations and one inspected leaves the other `cite:` not_assessed. Fabricated values with complete metadata and plausible locators → `mismatch` or unaudited. Imported BibTeX stays `declared`. Five-kind cross-reference fixture renders with zero citeproc warnings on the frozen pandoc (HTML + PDF). A changed definition with an unchanged claim sentence → prior judgment stale. A central `partly_supported`/minor → not research_ready. Research mode reports `research_ready` without `package_build`. Conflicting duplicates, dangling finding refs, a truncated last line and a continuation from another context do not inflate coverage. SVG external reference, raw TeX `\input`, and `9**9**9` are refused without external reads or an unbounded process.
- scientific layer: items have stable IDs within a snapshot. Each plain-code check gets a pass fixture and a fail fixture. Ledger validation rejects unknown IDs and bad locators. Coverage counts are computed by the host. Readiness fields are independent. Package builds, and a PDF failure still delivers everything else.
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
manuscript.md            restricted pandoc Markdown (see "Accepted content")
assets/figures/<id>/     spec.json + data.csv + provenance.json             (quantitative)
                         figure.svg + spec.json {"kind":"conceptual"}       (conceptual, agent-written SVG, sanitised)
assets/tables/<id>/      table.csv + spec.json + provenance.json
assets/symbols.json      {symbol: {definition, units, defined_in}}
assets/checks/<id>.json  declarative numeric spot checks for equation <id>
completion.json          {title, sections, gaps, central_claims: [quoted sentence text]}
```

### Labels and cross-references: host-owned rewriting

The author syntax is `{#sec:x}` on headings, `$$ ... $$ {#eq:x}`, `{{figure:x}}`, `{{table:x}}`, and references `@sec:x @fig:x @tbl:x @eq:x` (bare or in brackets). Plain pandoc + citeproc does **not** implement this: citeproc treats `@eq:x` as a missing citation and prints `{#eq:x}` literally. The prefixes `sec: fig: tbl: eq:` are therefore a **reserved namespace**. Source keys may not contain `:`, which is enforced at bundle preparation.

`xref.py` (pure, runs **before** pandoc/citeproc, skips fenced code and inline code) does the following:

1. Numbers sections, figures, tables and equations in document order.
2. Rewrites definitions to native pandoc anchors:
   - heading `{#sec-x}`
   - equation → `[]{#eq-x}` + `$$ ... \qquad (n) $$`
   - figure placeholder → `![Figure n: caption](assets/figures/x/figure.png){#fig-x}`
   - table placeholder → `::: {#tbl-x}` pipe table + `: Table n: caption` `:::`
3. Rewrites references to links: `[Figure n](#fig-x)`, `[Section n](#sec-x)`, etc.
4. Leaves unknown labels as literal `??(fig:x)` and records them in the `crossrefs` check.

Citations `[@src03, p. 12]` then pass untouched to `--citeproc`. Verified 2026-10-17: the rewritten form renders section, figure, table and equation links plus a citeproc citation with **no** warnings under both pandoc 2.11 and 2.14.2, to HTML and LaTeX. Tests run against the pandoc executable frozen by `maliang doctor` (path + sha256 + version recorded in `$MALACLAW_HOME/tools.json`), never "whatever is on PATH". The supported minimum is 2.11, and the acceptance fixture runs on the frozen binary.

### Accepted content and renderer limits

- **Order:** the policy applies to the **fully expanded** document the renderer consumes, after labels, captions and table cells have been inserted, not to the author's Markdown alone.
- **Captions and cells:** escaped as plain text. The supported rich subset there is pandoc citations, `@label` references and inline `$math$` without denied primitives. HTML, raw TeX and table syntax render literally.
- **Markdown:** `export` parses the expanded document with `pandoc -t json` and removes `RawBlock`/`RawInline` of any format, plus images whose target does not resolve inside the version's `assets/` (relative path only, no `..`, no symlink in the path, no scheme). Rejection produces a diagnostic. The Markdown source is preserved as `manuscript.source.md`, and the offending node is replaced by `(removed: raw content)`.
- **Assets:** author files are kept only as inactive evidence in `assets-source/`. `assets/` contains host-rendered outputs only. A rejected or unrenderable asset becomes an explicit `[asset unavailable: …]` placeholder, never the original file.
- **Math:** the TeX in `$...$`/`$$...$$` is checked against a denylist of primitives: `\input \include \openin \openout \read \write \immediate \catcode \def \edef \gdef \let \csname \newcommand \renewcommand \usepackage \special \directlua \href \url`. A hit means the equation check fails and the equation renders as verbatim code.
- **SVG (conceptual figures):** parsed with `xml.etree` after rejecting any `<!DOCTYPE`/`<!ENTITY`. The element allowlist is `svg g path rect circle ellipse line polyline polygon text tspan title desc defs marker linearGradient radialGradient stop`, with presentational attributes only. Rejected: `script`, `foreignObject`, `image`, `use`, any `on*` attribute, any `href`/`xlink:href`, and `url(` other than `url(#id)`. The SVG is re-serialised from the parsed tree. A failure leaves the figure as a diagnostic placeholder.
- **Renderers** (matplotlib, pandoc, TeX engine) run as subprocesses with cwd = package dir, timeout 120 s, `RLIMIT_AS` 2 GB (where the OS supports it) and `RLIMIT_FSIZE` 200 MB. TeX runs with `-no-shell-escape`, `-halt-on-error`, env `openin_any=p openout_any=p shell_escape=f`. Tectonic is run with `--untrusted`.
- **Arithmetic evaluator:** `ast`-based with an allowlist of nodes (`+ - * / **`, unary minus, parentheses, numbers, declared variables, `sqrt log exp sin cos`). It has bounds: ≤ 500 chars, ≤ 200 nodes, |exponent| ≤ 64, |intermediate| ≤ 1e300, and evaluation in a subprocess with a 2 s timeout.

### Figure spec (host-rendered, matplotlib, fixed kinds)

`spec.json`: `{kind: bar|line|scatter|histogram|errorbar|conceptual, caption, x: {column, label, units}, y: {column, label, units}, series?, error?, transformations: [typed op], discussed_in: [sec-id]}`. Typed transformation ops: `scale{column,factor}`, `log10{column}`, `percent{column,of}`, `filter_eq{column,value}`, `mean_by{group,column}`, `rename{from,to}`. They are applied by host code. There are no free-form strings.

`render.py` writes `figure.svg` + `figure.png` and records `render.json {data_sha, spec_sha, renderer_version, output_sha}`.

### Table spec

`spec.json`: `{caption, columns: [{name, units?, kind: number|text}], denominators?, aggregation?: [{type: sum|mean, of_rows|of_columns, equals_row|equals_column, tolerance}], qualitative: bool, discussed_in}`. Qualitative tables are captioned `[qualitative]`.

### Provenance and verification statuses (separated)

Declaring, attesting and checking are **different statuses**. Metadata presence never promotes a status.

**Source identity** (`inventory.json`, per key; CSL-JSON-compatible fields `id, kind, title, author[], issued, DOI|arXiv|URL, version|commit, original_path, sha256, extraction`):

| `identity` | Meaning | How set |
|---|---|---|
| `declared` | metadata exists (front matter, PDF info, imported BibTeX) | `--bib`, extraction |
| `resolved` | an identifier lookup returned metadata matching declared title/year | opt-in `--resolve-identifiers` |
| `attested` | the user explicitly attested identity | `maliang attest source <key> --by <name>` (recorded with time and the attested sha) |
| `unresolvable` | lookup failed or mismatched | resolver |
| `pinned` | repo at a commit | repo import |

`citation_identity` readiness accepts `resolved | attested | pinned`. BibTeX import yields `declared` only.

**Quantitative data** (figures, tables, `--results` empirical sources). Inputs are frozen: the data.csv sha, provenance sha and typed transformation list are recorded.

| `data_status` | Meaning |
|---|---|
| `undeclared` | no or incomplete provenance |
| `declared` | every row/cell range names `source_key + locator`, units present, transformations typed |
| `evidence_checked` | the host found, for every row, all of its raw numeric values **and** its text labels on one line of the locator's extracted text, and every declared unit at the locator. This shows co-location only, never experimental correctness. `data.csv` holds raw source values; transformations are applied at render time. |
| `values_present` | every value appears at its locator, but row association or units could not be established (e.g. swapped labels, broad locator, changed units). Not audited until a current review supports it or a person attests it. |
| `invalid` | the asset could not be read (bad JSON, wrong types, ragged CSV …) |
| `review_checked` | the research-review ledger has a `supported` verdict for the asset item, with evidence locators |
| `attested` | `maliang attest data <asset> --by <name>` |
| `mismatch` | the host check found a value not at its locator, or a recomputation differs |

**Audited** = `evidence_checked | review_checked | attested`, and never `mismatch`. `review_checked` and `attested` can promote only `declared` or `values_present`. Empirical `--results` metadata (dataset, method, configuration, units) yields `declared` (complete) or `undeclared`. That is completeness, not an audit. Captions of non-audited quantitative assets carry `[unaudited data]`.

### Manuscript inventory (`items.py`, pure, per snapshot)

IDs are stable **within one manuscript snapshot**. Across snapshots, nothing semantic is carried over (§11), so cross-version ID stability is not required.

- `sec:<label|slug>`
- `s:<n>` for every sentence, list item, inline table row or caption, and, when the export's `out_dir` is supplied, for **every inserted asset caption** (figures including conceptual, tables including qualitative) and **every data row of an inserted table** (`col: value; …`). Items are in document order (`n` = ordinal) with `text_sha` and a `location` (`manuscript.md:<line>`, `assets/tables/<id>/table.csv#row<i>`, `assets/<kind>/<id>/spec.json#caption`). CSV header rows and generated "Table n:" prefixes are not items. A malformed asset is an explicit diagnostic that makes the manuscript partial.
- `cite:<n>` for every citation occurrence (including captions and table cells), with `sentence_id, key, locator`
- `fig:<id>`, `tbl:<id>`, `eq:<id>`

Written to `items.json` together with `inventory_sha`.

### Plain-code checks (`checks/<name>.json`, per-item pass/fail + message)

- `citations`: unknown key, locator out of range (pages/lines/repo path+lines at pinned commit), duplicate identity (same DOI/sha), unused sources, missing title/author/year, reserved-namespace collision.
- `crossrefs`: undefined label references, defined but never referenced labels.
- `content`: rejected raw nodes, non-asset image paths, math denylist hits, SVG sanitiser failures.
- `figures`: spec schema, data columns exist, labels/units, render success, PNG non-empty and ≥ 300 px, `data_status`.
- `tables`: schema, aggregation checks within tolerance, units present, `data_status`.
- `equations`: `pandoc -t html --mathml` renders without warnings, label resolves, every symbol token appears in `symbols.json`, numeric spot checks. Dimensional analysis is recorded as `not_assessed`.
- `codebase`: every `@repo` locator exists at the pinned commit.

Each check result records `inputs_sha`. A check is reused across snapshots only when its `inputs_sha` is unchanged. Otherwise it is recomputed, which is cheap. None of these delete or block the draft. They feed readiness (§11).

## 11. Modes, research review, readiness, package

### Modes

`maliang draft --mode draft|research|submission` is a fixed sequence of jobs with no loop:

- `draft`: prepare → draft → checks → export.
- `research`: draft + one research-review job under its own declared `--review-budget` (tokens + wall time). It yields `research_ready`.
- `submission`: research + package. It yields `submission_ready`.

The selected mode and review allowance are persisted with the run. If the draft is interrupted, `maliang resume` completes **the draft only**. `maliang continue RUN` then runs the remaining selected stages within the stored allowance, so nothing spends silently. `status` shows the pending stages.

The draft is exported before the review starts. Review failure never revokes it.

### Research-review obligations (host-defined, complete denominator)

From `items.json` the host derives **every** obligation before the session starts. The reviewer cannot remove an obligation.

| Obligation key | For | Required disposition |
|---|---|---|
| `classify:s:<n>` | every sentence | `classification` ∈ `factual_claim | attributed_finding | code_observation | interpretation | proposed_work | background_definition | non_claim` |
| `support:s:<n>` | every sentence classified `factual_claim`, `attributed_finding` or `code_observation` (created once classification arrives), plus every sentence with ≥ 1 citation (always) | `verdict` |
| `cite:<n>` | every citation occurrence, individually | `verdict` for that occurrence's source+locator |
| `asset:fig:<id>` / `asset:tbl:<id>` | every quantitative figure/table | `verdict` on data, presentation and agreement with prose |
| `asset:eq:<id>` | every equation | `verdict` on notation, assumptions and references |

Centrality: `central` = sentence quoted in `completion.json.central_claims` (writer-declared) **or** marked central by the reviewer. Centrality only adds strictness. It never removes an obligation.

An obligation with no valid row is `not_assessed`, and its ID is listed. Reviewing a sentence does not discharge its `cite:` obligations.

### Research-review job

One Claude Code session, skill `research-review.md`. Read-only inputs: manuscript snapshot, bundle, inventory, `items.json`, `obligations.json`, `rubric.json` (versioned, sha recorded), `checks/*.json`, rendered PNGs (visual inspection via Read). The skill tells the reviewer to work in document order and write each row as it goes, so a partial ledger is useful.

Outputs:

- `review/ledger.jsonl`, one row per obligation: `{finding_id (reviewer-local, unique), obligation, classification?, verdict?: supported|partly_supported|contradicted|insufficient_evidence, central?: bool, evidence: [{source_key, locator}], explanation, severity: critical|major|minor|none}`
- `review/scorecard.json`: `{rubric_id, rubric_sha, dimensions: {name: {score|not_applicable, scale, reasons, finding_ids}}}`. There is no overall score.
- `review/report.md`.

### Ledger validation and merge (host, pure)

- Each row gets `row_id = <attempt_id>:<line_no>` and `finding_ref = <attempt_id>:<finding_id>`.
- **Context binding:** a ledger is accepted only for `review_context_sha` = sha256 of `{manuscript sha, inventory_sha, bundle sha, asset shas, rubric sha, obligations sha, skill sha, checks inputs}`. The value is written into the attempt brief and recomputed by the host.
- Truncation: lines are parsed independently. An unparseable **final** line is ignored and logged as `truncated`. An unparseable middle line is rejected and logged. Valid rows before it are kept.
- A row is rejected if: the obligation is unknown, the category/field combination doesn't fit the obligation (e.g. `classification` on a `cite:` key), the enum is invalid, or an evidence locator is out of range. A rejected row leaves the obligation `not_assessed (invalid_row)`.
- **Duplicates:** more than one row for the same obligation in the same context: identical dispositions collapse into one, and conflicting dispositions mark the obligation `conflict`, which counts as unresolved, with both row_ids kept.
- **Continuation** (`maliang research-review <run> --continue`, an explicitly authorised new invocation): the brief lists only `not_assessed`/`invalid_row`/`conflict` obligations. Its rows are accepted only if its `review_context_sha` equals the original's. Rows for obligations already validly discharged are rejected (`already_discharged`).
- Scorecard `finding_ids` that don't resolve to a valid `finding_ref` are listed as `dangling` and the dimension is marked `unsupported_score`.
- Coverage is computed only from validated rows. The host never accepts model-reported counts. Per category: `obligations, discharged, unresolved, not_assessed`. A review that ends early reports `partial` with the remaining IDs.

### Reuse across revisions

**Semantic judgments are not reused across snapshots.** Any change to the manuscript, bundle, assets, rubric or skill changes `review_context_sha`, and every prior ledger becomes `stale` for the new snapshot. Plain-code check results are reused per-check when their `inputs_sha` is unchanged. Narrower semantic reuse is out of scope until a dependency contract for definitions/assumptions/context is specified and tested.

### Assessment (current readiness)

Readiness is computed by `assessment.assess(run, version)`, not read from a stored file. The assessment identity covers:
- manuscript, artifact and bundle hashes
- attestation and identifier-resolution files
- the merged ledger and the current review context
- check-policy version, `tools.json` and the rubric

Results are cached under that identity, so stale JSON never wins. Supported asset judgments from a current, non-stale review feed `review_supported` into the plain-code checks and data statuses before readiness is computed. Attestations and resolutions refresh readiness with no model call. `status`, research review and packaging all use the same assessment. A review of an earlier version only makes the current version `stale`.

### Readiness (pure code)

Per-obligation outcome (`P` = pass, `B` = blocks; "unresolved" counts as B):

| Disposition | non-central | central |
|---|---|---|
| missing / `invalid_row` / `conflict` / stale | B | B |
| classification `interpretation`, `proposed_work`, `background_definition`, `non_claim` | P | P, **unless** the sentence has a citation (then its `support:` obligation applies) |
| `supported` (severity none/minor) | P | P |
| `supported` with severity major/critical | B | B |
| `partly_supported` | P if severity ∈ {none, minor}, else B | **B** |
| `insufficient_evidence` | B if severity ∈ {major, critical}, else P (listed) | **B** |
| `contradicted` | **B** | **B** |

Any row with severity `critical` blocks, whatever its verdict. `cite:` obligations use the non-central column unless their sentence is central. Asset obligations use the central column.

Fields (each independent, each with reason + item IDs):

| Field | Pass condition |
|---|---|
| `manuscript_complete` | validation has no problems |
| `citation_identity` | every occurrence resolves; every cited source identity ∈ {resolved, attested, pinned} |
| `review_coverage` | every obligation has a disposition (no missing/invalid/conflict/stale) |
| `review_findings` | no obligation evaluates to B in the truth table |
| `asset_checks` | all content/figure/table/equation/codebase checks pass; every quantitative asset audited, none `mismatch` |
| `package_build` | package built; no missing refs/labels/assets (only evaluated in submission mode; `not_built` otherwise) |

- `research_ready` = `manuscript_complete ∧ citation_identity ∧ review_coverage ∧ review_findings ∧ asset_checks`.
- `submission_ready` = `research_ready ∧ package_build`.

Scores are always advisory. **No score threshold participates in readiness** until calibration is documented. Human review of central claims remains required, and the report says so.

### Calibration

`rubric.json` (versioned) + `maliang calibrate <human-ledger.jsonl> --against <run>` reports per-obligation-category agreement and a confusion matrix. Human labels are user work. This builds the tool and format.

### Paper package

`maliang package <run> [--version N] [--rebuild]` → a package is **reused** only if it succeeded, its files verify against `package.json`, and its identity matches. The identity covers the manuscript hash, the version's assessment, `tools.json` and the package policy. Otherwise the package is rebuilt in a temp directory, and the previous one is kept as `package-prev-<n>`. The package regenerates captions from current data statuses. Older versions use their own assessment. PDF builds suppress LaTeX's own caption label, because the host numbering is already in the caption.

Layout: `exports/<run>/v<N>/package/`: `manuscript.md` (xref-rewritten, assets inserted), `references.json`, `refs.bib`, `assets/` (svg, png, data, provenance, render.json), `manuscript.pdf` (frozen pandoc `--citeproc`, engine from `tools.json`: xelatex → tectonic, limits as in §10), `manuscript.html`, `review/`, `readiness.json`, `build-report.md` (missing refs/labels/assets, pandoc warnings, engine, rejected content). Every file is bound to one manuscript sha recorded in `package.json`. A PDF failure still delivers everything else and is recorded.

### Dependencies

`mrmaliang`: `malaclaw`, `pypdf`, `matplotlib`. External tools frozen by `maliang doctor` into `tools.json`: pandoc ≥ 2.11, xelatex or tectonic.

## Appendix A. Spec review dispositions (review of 4e00f57)

| ID | Finding | Disposition |
|---|---|---|
| F1 | reviewer controls the uncited-claim denominator | Accepted. Every sentence gets a host-defined `classify:` obligation, and every citation occurrence its own `cite:` obligation (§11). |
| F2 | metadata promoted to verification | Accepted. Separate declared / resolved / attested / pinned identity and undeclared / declared / evidence_checked / review_checked / attested / mismatch data statuses (§10). |
| F3 | startup/reconcile race, duplicate workers, host death | Accepted. Phases, unique live-attempt index, detached supervisor handshake, pid + start-time identity, resume eligibility (§3, §4). |
| F4 | budgets without reservations | Accepted. Dispatch-reservation charging, token budgets serialise, per-attempt unknown-usage disposition (§3, §4). |
| F5 | isolation probe warning-only, `--allowedTools` not exhaustive | Accepted. `--tools` + `--restricted` + `--safe-mode`, every probe required with denial evidence, qualification keyed on full configuration (§5). |
| F6 | cross-reference syntax unsupported by pandoc/citeproc | Accepted, reproduced. Host-owned `xref.py` rewriting before citeproc, verified on pandoc 2.11 and 2.14.2 (§10). |
| F7 | review reuse misses context | Accepted. No semantic reuse across snapshots; per-check reuse of plain-code checks only (§11). |
| F8 | central partly_supported passes | Accepted. Explicit truth table (§11). |
| F9 | research readiness needs a package | Accepted. `research_ready` vs `submission_ready` (§11). |
| F10 | ledger ids/merge undefined | Accepted. Host row ids, context binding, duplicate/conflict/continuation/truncation rules (§11). |
| F11 | rendering boundary | Accepted. Content policy, SVG allowlist, TeX denylist + no shell escape, renderer resource limits, bounded evaluator, typed transformations (§10). |


## Appendix B. Implementation review dispositions (remaining-work review, 2026-10-17)

Every item below is implemented and tested offline. The verification record is `docs/verification/2026-10-18-offline-candidate.md`.

| Task | Contract now in force | Spec section |
|---|---|---|
| T01 | Guardian launch after durable registration; launch marker proves non-dispatch; `uncertain` phase plus `malaclaw settle`; fenced late transitions | §4 Startup, Reconcile |
| T02 | Per-attempt budget ownership; atomic budget switch on resume; v2.0 database migration with backup | §4 Admission |
| T03 | The saved snapshot is authoritative on resume (including deletions); corrupt snapshots refused; preparation failure is non-dispatch | §4 Resume |
| T04 | Validated asset readers; malformed assets become per-asset diagnostics and placeholders; a draft whose output contract failed is exported as an explicit `partial-draft` (job stays `failed`); partial or rejected revisions never become the current version | §6, §10 |
| T05 | Content policy on the expanded document; escaped captions and cells; canonical asset paths; `assets-source/` evidence | §10 |
| T06 | Inventory includes asset captions and table rows with locations | §10 |
| T07 | Continuations accept obligations derived earlier | §11 |
| T08 | Readiness is a current assessment; review promotion of uncheckable data | §11 Assessment |
| T09 | Identity-bound package reuse and safe rebuild | §11 Paper package |
| T10 | Row association + units for `evidence_checked`; `values_present`; supported verdicts need evidence and an explanation; citation judgments must cite the judged source | §10, §11 |
| T11 | Qualification policy version in the config identity; only permission-style errors count as refusals; incomplete usage stays unknown; budget wall limit enforced; real `claude` refused under test | §4, §5 |
| T12 | Persisted mode intent and `maliang continue`; missing inputs fail before dispatch; truthful exit codes; validated `attest` | §11 Modes |

**What `research_ready` means:** the manuscript passes the implemented review policy above under the recorded assessment. It is not publication certification. Model judgments are review evidence, not truth, and human review of central claims remains required.

**Supported operating envelope:** not yet measured. Live evaluation (T15–T19) is pending authorisation. The default target of 4,000 words is a setting, not a demonstrated capacity, and nothing here supports claims at the historical long-survey scale.


## Appendix C. Follow-up review dispositions (review-2026-10-18)

| ID | Contract now in force |
|---|---|
| F01 | Asset text is escaped to the supported subset. On the final AST, all attribute key-values are removed, ids and classes must be plain identifiers, links are limited to http(s)/mailto/#, and images are confined to assets/. The same policy applies to export and package. |
| F02 | The guardian stops its entire process group (members signalled individually, SIGKILL after grace) on supervisor loss, hard deadline, SIGTERM and normal worker exit. Detached processes are out of scope. |
| F03 | Recorded leader start time matches (alive or zombie) → clean the group. Different start time → PID reused, nothing signalled. Unreadable process table → uncertain. |
| F04 | Units are checked on each row's own source line. A different known unit adjacent to a value → `mismatch`. A missing unit → `values_present`. |
| F05 | `wall_seconds_limit` is cumulative active time. Attempts sharing a wall-limited budget are serialised, and lost/settled attempts are charged elapsed time as unknown. |
| F06 | A bundle's identity is the hash of its content manifest. Assessment verifies the bundle and manuscript artifact before any cache lookup. Corruption gives an all-failing, non-cached result, and packaging refuses. |
| F07 | Obligations come from the validated asset reader. An unreadable or missing asset keeps a conservative `asset:` obligation. |
