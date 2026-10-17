# MalaClaw + MrMaLiang v2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the v2 execution core (MalaClaw) and the scientific writing product (MrMaLiang) defined by the spec, as an installed CLI that delivers a draft first and reports research/submission readiness from plain-code checks plus one review session.

**Architecture:** `malaclaw` is a stdlib-only Python package: SQLite (WAL) state, content-addressed artifacts, a detached per-attempt supervisor, a script adapter and a qualified Claude Code adapter. `mrmaliang` depends on it and adds source bundles, skills, deterministic validation/checks/rendering, the review ledger, readiness and exports. Every model call is one native session. Everything else is plain code.

**Tech Stack:** Python ≥ 3.12 (developed on 3.13.1), `uv`, `pytest`, `pypdf`, `matplotlib`, pandoc ≥ 2.11 (frozen binary), xelatex/tectonic, Claude Code CLI 2.1.302.

**Spec:** `MrMaLiang/docs/specs/2026-10-17-greenfield-v2-design.md` (commit `2af136b`). Source design: `greenfield-malaclaw-mrmaliang-design.md`.

Paths below are relative to `/Users/ll/Documents/Zhiyuan Liu/github/`. MalaClaw work commits in `MalaClaw/` (branch `main-v2`), MrMaLiang work in `MrMaLiang/` (branch `main-v2`).

## Global Constraints

- Python `>=3.12`. `malaclaw` runtime deps: **none** (stdlib only). `mrmaliang` runtime deps: `malaclaw`, `pypdf`, `matplotlib`.
- State home: `$MALACLAW_HOME`, default `~/.malaclaw`. Tests always set `MALACLAW_HOME` to a tmp dir.
- `max_workers` default 3 (`MALACLAW_MAX_WORKERS` or `config.json`).
- Wall limit default 2400 s; snapshot interval 30 s; stable window 5 s; reserved grace 60 s; CLI handshake wait 15 s; cancel observe ≤ 2 s; SIGTERM→SIGKILL 10 s.
- Execution status: `queued | running | completed | interrupted | blocked | cancelled | failed`. Artifact status: `none | partial | complete`. Attempt phase: `reserved | starting | running | ended`. Dispatch: `none | known_not_dispatched | dispatched | uncertain`.
- **No live model calls, no pushes, no release** without explicit user authorisation. Tests use the script adapter and `tests/fakes/fake_claude.py`.
- No model job is retried automatically. Resume is always explicit.
- The agent never executes code; host renderers run as bounded subprocesses (timeout 120 s, `RLIMIT_AS` 2 GB where supported, `RLIMIT_FSIZE` 200 MB; TeX `-no-shell-escape`, `openin_any=p openout_any=p shell_escape=f`; tectonic `--untrusted`).
- Citation syntax is pandoc-native: `[@key, p. 12]`, `[@key, pp. 12-14]`, `[@key, ll. 40-55]`, `[@repo, path/x.py:10-30]`. Source keys contain no `:`. `sec: fig: tbl: eq:` are reserved label prefixes.
- Exports never overwrite a previous version directory. A failed renderer never removes Markdown deliverables.
- Draft exports carry `> Unqualified draft — not reviewed for scientific accuracy.`

## Review Focus

1. **PDFs with no text layer / garbled extraction** — a scanned PDF must be reported `extraction: failed|partial` and listed in the delivery report, never silently treated as empty-but-ok. Test added in Task 11.
2. **Manuscripts with non-ASCII text, headings without labels, and duplicate heading text** — slugs and sentence ordinals must stay unique and deterministic. Test added in Task 13.
3. **Agent writes extra files or symlinks in `out/`** (e.g. a symlink to `~/.ssh/id_rsa`) — publication must refuse to follow symlinks out of the directory. Test added in Task 2.
4. **`MALACLAW_HOME` path containing spaces** (the user's real tree has `Zhiyuan Liu`) — every subprocess call must pass argv lists, never shell strings. Test added in Task 6 (home path with a space).
5. **Killed during export** — a half-written `exports/<run>/v<N>/` must not be mistaken for a complete version; exports write to a tmp dir and rename. Test added in Task 19.

---

## File structure

```
MalaClaw/
  pyproject.toml
  src/malaclaw/__init__.py
  src/malaclaw/home.py          Home paths + config
  src/malaclaw/store.py         schema, tx(), row helpers
  src/malaclaw/artifacts.py     publish/verify/scan_orphans/StaleFence
  src/malaclaw/procs.py         process identity + group signalling
  src/malaclaw/adapters/__init__.py   get_adapter registry
  src/malaclaw/adapters/base.py       Adapter protocol, UsageReport
  src/malaclaw/adapters/script.py     ScriptAdapter
  src/malaclaw/adapters/claude_code.py ClaudeCodeAdapter + stream parser
  src/malaclaw/jobs.py          JobSpec, submit, status, cancel, resume, accept_usage, reconcile
  src/malaclaw/supervise.py     detached supervisor (python -m malaclaw.supervise)
  src/malaclaw/qualify.py       qualification probes + record
  src/malaclaw/cli.py           `malaclaw` entrypoint
  tests/conftest.py, tests/fakes/fake_claude.py, tests/test_*.py

MrMaLiang/
  pyproject.toml
  src/mrmaliang/__init__.py
  src/mrmaliang/sources.py      bundle preparation + inventory
  src/mrmaliang/brief.py        brief rendering
  src/mrmaliang/skills/{draft,review,revise,research-review}.md, rubric.json
  src/mrmaliang/items.py        per-snapshot manuscript inventory
  src/mrmaliang/validate.py     draft validators (malaclaw validator entrypoints)
  src/mrmaliang/xref.py         label/crossref rewriting
  src/mrmaliang/sanitize.py     content policy
  src/mrmaliang/safe_eval.py    bounded arithmetic evaluator
  src/mrmaliang/bounded.py      bounded subprocess runner
  src/mrmaliang/render.py       figure/table rendering
  src/mrmaliang/provenance.py   identity/data statuses, attest
  src/mrmaliang/checks.py       plain-code checks
  src/mrmaliang/tools.py        doctor / tools.json
  src/mrmaliang/export.py       versioned exports
  src/mrmaliang/reviews.py      review status table
  src/mrmaliang/review.py       obligations, ledger validation/merge, coverage
  src/mrmaliang/readiness.py    truth table + fields
  src/mrmaliang/package.py      paper package
  src/mrmaliang/calibrate.py    calibration report
  src/mrmaliang/app.py          draft/review/revise/research-review/package orchestration
  src/mrmaliang/cli.py          `maliang` entrypoint
  tests/...
  scripts/install_test.sh
  DECISION.md
```

## Plan-level rulings

- Ruling: this plan states exact interfaces, file responsibilities and concrete test cases per task, and gives full code only for the contracts most likely to be implemented wrongly (schema, admission, reconcile, xref, readiness truth table). The other code is written during execution under TDD — the user asked to plan and implement in one pass, and duplicating ~6k lines of code into the plan would double the cost — cost if wrong: an executor other than the author has less guidance on routine code.
- Ruling: Python `>=3.12` floor, developed and tested on 3.13.1 (the only local interpreter) — cost if wrong: an untested 3.12 incompatibility.

---

### Task 1: MalaClaw scaffold, Home, Store schema

**Files:**
- Create: `MalaClaw/pyproject.toml`, `MalaClaw/src/malaclaw/{__init__,home,store}.py`, `MalaClaw/tests/conftest.py`, `MalaClaw/tests/test_store.py`

**Interfaces:**
- Produces:
  - `home.Home(root: Path)` with attributes `root, db_path, artifacts, tmp, attempts, exports, qualification_path, tools_path, config_path`; `Home.ensure() -> Home` creates dirs; `home.get_home() -> Home` (env `MALACLAW_HOME`, else `~/.malaclaw`); `Home.max_workers() -> int`.
  - `store.Store(home: Home)`; `Store.tx() -> ContextManager[sqlite3.Connection]` (BEGIN IMMEDIATE, commit/rollback); `Store.read() -> ContextManager[sqlite3.Connection]`; rows are `sqlite3.Row`.
  - `store.new_id(prefix: str) -> str` (`prefix-` + 12 hex chars).
  - `Store.create_budget(token_limit: int|None, invocation_limit: int|None, wall_seconds_limit: int|None) -> str`.
  - `Store.get_run(run_id) -> dict|None`, `Store.get_attempt(attempt_id) -> dict|None`, `Store.list_runs(limit=50) -> list[dict]`, `Store.live_attempt(run_id) -> dict|None`.
  - `Store.set_run(conn, run_id, **fields)`, `Store.set_attempt(conn, attempt_id, **fields)` (updates `updated_at`).
  - `Store.add_usage(conn, attempt_id, kind, value, known: bool)`; `Store.usage_for_run(run_id) -> dict[kind, {"value": int, "known": bool}]`.

Schema (exact):

```sql
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS budgets(id TEXT PRIMARY KEY, token_limit INTEGER, invocation_limit INTEGER,
  wall_seconds_limit INTEGER, created_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, app TEXT NOT NULL, job_type TEXT NOT NULL,
  input_hash TEXT NOT NULL, spec_hash TEXT NOT NULL, spec_json TEXT NOT NULL,
  exec_status TEXT NOT NULL, artifact_status TEXT NOT NULL DEFAULT 'none',
  reason TEXT, next_action TEXT, budget_id TEXT REFERENCES budgets(id),
  current_fence INTEGER NOT NULL DEFAULT 0, created_at REAL NOT NULL, updated_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS attempts(id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id),
  seq INTEGER NOT NULL, fence INTEGER NOT NULL, phase TEXT NOT NULL, dispatch TEXT NOT NULL DEFAULT 'none',
  sup_pid INTEGER, sup_start TEXT, worker_pid INTEGER, worker_pgid INTEGER, worker_start TEXT,
  deadline_at REAL, adapter_id TEXT, adapter_config_sha TEXT, session_id TEXT, workdir TEXT,
  reserved_at REAL NOT NULL, started_at REAL, ended_at REAL, outcome TEXT, reason TEXT,
  usage_disposition TEXT, disposition_by TEXT, disposition_at REAL, cancel_requested INTEGER NOT NULL DEFAULT 0,
  updated_at REAL NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS one_active ON attempts(run_id) WHERE phase != 'ended';
CREATE TABLE IF NOT EXISTS usage(attempt_id TEXT NOT NULL REFERENCES attempts(id), kind TEXT NOT NULL,
  value INTEGER NOT NULL, known INTEGER NOT NULL, PRIMARY KEY(attempt_id, kind));
CREATE TABLE IF NOT EXISTS artifacts(sha256 TEXT NOT NULL, run_id TEXT NOT NULL, attempt_id TEXT,
  kind TEXT NOT NULL, created_at REAL NOT NULL, PRIMARY KEY(sha256, run_id, kind));
CREATE INDEX IF NOT EXISTS runs_reuse ON runs(job_type, input_hash, spec_hash, exec_status);
```

- [ ] **Step 1: Write failing tests** in `tests/test_store.py`: `test_home_respects_env` (MALACLAW_HOME), `test_schema_wal_mode` (`PRAGMA journal_mode` == `wal`), `test_one_live_attempt_per_run` (second insert with phase `reserved` raises `sqlite3.IntegrityError`; after first set to `ended`, insert succeeds), `test_usage_upsert_and_known_flag` (add_usage twice same kind replaces value; `usage_for_run` aggregates across attempts and `known` is the AND), `test_budget_create`.
- [ ] **Step 2:** `cd MalaClaw && uv run pytest -q` → Expected: FAIL (module not found).
- [ ] **Step 3:** Write `pyproject.toml` (hatchling, `requires-python=">=3.12"`, no deps, `[project.scripts] malaclaw="malaclaw.cli:main"`, dev group `pytest`), `home.py`, `store.py` (`sqlite3.connect(db, timeout=30, isolation_level=None)`; `tx()` executes `BEGIN IMMEDIATE`).
- [ ] **Step 4:** `uv run pytest -q` → Expected: 5 passed.
- [ ] **Step 5:** Commit `feat(core): home, sqlite store schema`.

### Task 2: Artifact publication

**Files:** Create `MalaClaw/src/malaclaw/artifacts.py`, `MalaClaw/tests/test_artifacts.py`

**Interfaces:**
- Consumes: `Home`, `Store` (Task 1).
- Produces: `class StaleFence(Exception)`; `class UnsafeArtifact(Exception)`; `manifest_for(dir: Path) -> dict[str, str]` (sorted relpath→sha256; raises `UnsafeArtifact` on symlinks or non-regular files); `stage(home, src_dir: Path) -> tuple[str, Path]` (copy to `tmp/<uuid>`, write `manifest.json`, return `(sha, tmp_path)`; sha = sha256 of canonical manifest JSON); `publish(store, home, run_id, attempt_id: str|None, src_dir: Path, kind: str, fence: int|None=None) -> str` (stage → rename → fenced commit; `fence=None` only for `kind='input'`); `verify(home, sha) -> bool`; `artifact_path(home, sha) -> Path`; `scan_orphans(store, home) -> dict{"orphans": [sha], "stale_tmp": [path]}`; `latest(store, run_id, kinds: tuple[str,...]) -> str|None`.
- Publication sets `runs.artifact_status`: `complete` on `kind='complete'`; `partial` on `kind='partial'` unless already complete.

- [ ] **Step 1: Failing tests:** `test_publish_is_content_addressed_and_idempotent` (same content twice → same sha, one dir), `test_stale_fence_rejected` (attempt fence 1, run current_fence 2 → `StaleFence`, artifact dir remains but no row → reported by `scan_orphans`), `test_publish_ended_attempt_rejected`, `test_verify_detects_corruption` (modify a file → False), `test_symlink_refused` (Review Focus 3: `out/key -> /etc/hosts` → `UnsafeArtifact`, nothing in `artifacts/`), `test_stale_tmp_reported` (tmp dir mtime > 1 h ago).
- [ ] **Step 2:** run → FAIL. **Step 3:** implement. **Step 4:** run → PASS 6/6 (+5 prior). **Step 5:** commit `feat(core): content-addressed fenced publication`.

### Task 3: Process identity

**Files:** Create `MalaClaw/src/malaclaw/procs.py`, `MalaClaw/tests/test_procs.py`

**Interfaces:**
- Produces: `start_time(pid: int) -> str|None` (macOS/BSD: `ps -o lstart= -p PID` with `LC_ALL=C`; Linux: field 22 of `/proc/PID/stat`; None if absent); `alive(pid, start: str|None) -> bool` (pid exists AND start_time(pid)==start); `signal_group(pgid: int, pid: int, start: str, sig: int) -> bool` (re-checks identity first; returns False and sends nothing on mismatch); `terminate_group(pgid, pid, start, grace=10.0) -> bool` (SIGTERM, poll, SIGKILL).

- [ ] **Step 1: Failing tests:** `test_start_time_of_self`, `test_alive_false_for_wrong_start`, `test_signal_group_refuses_on_identity_mismatch` (spawn `sleep 30` in new session, pass wrong start → False, process still alive), `test_terminate_group_kills_child_tree` (spawn `sh -c 'sleep 30 & wait'` with `start_new_session=True` → both gone within 12 s).
- [ ] **Step 2–4:** fail → implement → `uv run pytest tests/test_procs.py -q` PASS 4/4.
- [ ] **Step 5:** commit `feat(core): process identity and safe group signalling`.

### Task 4: Adapter protocol and script adapter

**Files:** Create `MalaClaw/src/malaclaw/adapters/{__init__,base,script}.py`, `MalaClaw/tests/test_adapters_script.py`

**Interfaces:**
- Produces:
  ```python
  @dataclass
  class UsageReport:
      known: bool
      invocations: int = 1
      turns: int | None = None
      input_tokens: int = 0
      output_tokens: int = 0
      cache_read_tokens: int = 0
      cache_write_tokens: int = 0
      session_id: str | None = None
      is_error: bool = False
      error_text: str = ""
      def as_usage_rows(self) -> list[tuple[str, int, bool]]  # turns row only when turns is not None; turns known only if self.known

  class Adapter(Protocol):
      id: str
      requires_qualification: bool
      def config_sha(self) -> str: ...
      def build_command(self, workdir: Path, prompt: str, model: str | None) -> list[str]: ...
      def parse_events(self, events_path: Path) -> UsageReport: ...
      def classify_failure(self, report: UsageReport, stderr: str, returncode: int) -> tuple[str, str]: ...  # (exec_status, reason)

  def get_adapter(name: str, options: dict) -> Adapter   # "script" | "claude_code"
  ```
- `ScriptAdapter(argv: list[str])`: `build_command` returns `argv + [prompt]`; cwd = workdir; `parse_events` returns `UsageReport(known=True)`; `classify_failure` → `("failed","worker_error")`; `requires_qualification=False`.

- [ ] Steps: failing tests `test_script_adapter_command`, `test_usage_rows_turns_only_when_known` (UsageReport(known=False, turns=None) → no turns row; known=True turns=3 → ("turns",3,True)), `test_registry_unknown_adapter_raises` → implement → PASS → commit `feat(core): adapter protocol and script adapter`.

### Task 5: JobSpec and admission

**Files:** Create `MalaClaw/src/malaclaw/jobs.py` (admission part), `MalaClaw/tests/test_admission.py`

**Interfaces:**
- Consumes: Tasks 1, 2, 4.
- Produces:
  ```python
  @dataclass
  class Limits: wall_seconds: int = 2400; snapshot_interval: float = 30.0; stable_seconds: float = 5.0
  @dataclass
  class WorkspacePlan:
      readonly: dict[str, str] = {}   # dest relpath -> source path (file or dir) copied then chmod a-w
      seed_out: dict[str, str] = {}   # dest relpath under out/ -> source path
      files: dict[str, str] = {}      # dest relpath -> literal text (brief.md, skill.md, ...)
  @dataclass
  class JobSpec:
      app: str; job_type: str; version: str; inputs: dict[str, str]; adapter: str
      prompt: str; workspace: WorkspacePlan; outputs: list[str]
      adapter_options: dict = {}; model: str | None = None
      validator: str | None = None   # "module:function" -> fn(out_dir: Path) -> Validation
      limits: Limits = Limits(); budget_id: str | None = None; reuse: bool = True
      def spec_hash(self) -> str   # sha256 canonical JSON of asdict(self) minus budget_id
      def input_hash(self) -> str  # sha256 canonical JSON of inputs
  @dataclass
  class Validation: ok: bool; problems: list[str]; partial: bool = False
  @dataclass
  class Admission: run_id: str; attempt_id: str | None; exec_status: str; reason: str | None; reused: bool = False
  def admit(store, home, spec: JobSpec, run_id: str | None = None, now=time.time) -> Admission
  def qualification_ok(home, adapter) -> tuple[bool, str | None]   # script adapter → (True, None); Task 9 fills claude_code
  ```

`admit` body (exact order, single `store.tx()`):

```python
with store.tx() as c:
    if run_id is None and spec.reuse:
        r = c.execute("SELECT id FROM runs WHERE job_type=? AND input_hash=? AND spec_hash=? "
                      "AND exec_status='completed' ORDER BY created_at DESC", (...)).fetchall()
        for row in r:
            sha = latest(...)   # complete artifact
            if sha and verify(home, sha): return Admission(row["id"], None, "completed", "reused", True)
    if run_id is None: insert run (exec_status='queued')
    else: check eligibility (see Task 7 RESUMABLE); raise NotResumable(reason)
    live = c.execute("SELECT id FROM attempts WHERE run_id=? AND phase!='ended'", (run_id,)).fetchone()
    if live: raise AlreadyActive(live["id"])
    n_live = count(attempts where phase!='ended')
    if n_live >= home.max_workers(): set run queued/capacity; return
    if spec.budget_id:
        b = budget row
        unk = attempts in budget with usage known=0 (or dispatch='uncertain') and usage_disposition IS NULL
        if unk: set run blocked/unknown_usage next_action names ids; return
        charge = count(attempts in budget where dispatch != 'known_not_dispatched')
        if b.invocation_limit is not None and charge >= b.invocation_limit: blocked/budget_exhausted; return
        if b.token_limit is not None:
            if any live attempt in budget: queued/budget_serialised; return
            if known_tokens(budget) >= b.token_limit: blocked/budget_exhausted; return
    ok, why = qualification_ok(home, adapter)
    if not ok: blocked/adapter_unqualified; return
    fence = run.current_fence + 1
    insert attempt(phase='reserved', dispatch='none', fence, seq, deadline_at=now+wall, adapter_config_sha, reserved_at=now)
    set run current_fence=fence, exec_status='running', reason=None
```

Known tokens for a budget = sum of `input_tokens + output_tokens` usage rows (cache tokens excluded and reported separately).

- [ ] **Step 1: Failing tests:** `test_new_run_admitted_reserved`, `test_capacity_queues` (max_workers=1, one live attempt in another run → queued/capacity), `test_invocation_limit_reservation` (limit 1: first admit reserved; second run admit → blocked/budget_exhausted even though no usage recorded yet), `test_known_not_dispatched_releases` (first attempt ended with dispatch known_not_dispatched → second admitted), `test_uncertain_does_not_release` (dispatch uncertain → blocked/unknown_usage), `test_token_budget_serialises` (token_limit set, live attempt in budget → queued/budget_serialised), `test_unknown_usage_blocks_until_accepted` (usage known=0, disposition NULL → blocked naming attempt id; set disposition accepted_unknown → admitted; usage row still known=0), `test_reuse_identical_completed`, `test_reuse_skips_corrupt_artifact`, `test_concurrent_admission_processes` (two `multiprocessing` processes admitting under invocation_limit=1 → exactly one reserved).
- [ ] **Step 2–4:** fail → implement → PASS 10/10.
- [ ] **Step 5:** commit `feat(core): admission with reservations and budgets`.

### Task 6: Supervisor, submit, wait, workspace

**Files:** Create `MalaClaw/src/malaclaw/supervise.py`; extend `MalaClaw/src/malaclaw/jobs.py`; Test `MalaClaw/tests/test_supervise.py`

**Interfaces:**
- Consumes: Tasks 1–5.
- Produces:
  - `jobs.submit(spec, home=None, wait: bool=False, timeout: float|None=None) -> Admission` — admit; if reserved: build workdir, spawn `[sys.executable, "-m", "malaclaw.supervise", attempt_id]` with `start_new_session=True`, env `MALACLAW_HOME`; on `OSError` mark `spawn_refused`/`known_not_dispatched`/run failed. Then wait ≤ 15 s for phase ≠ reserved. If `wait`, call `wait_run`.
  - `jobs.prepare_workdir(home, attempt_id, spec) -> Path` — `attempts/<id>/{sources,out}`; copies `readonly` (then `chmod -R a-w`), `seed_out`, writes `files`; writes `spec.json`.
  - `jobs.wait_run(store, run_id, timeout=None, poll=0.5) -> dict` (run row once no live attempt).
  - `jobs.load_validator(path: str) -> Callable`.
  - `supervise.main(argv)`: handshake (reserved+fence → starting, sup_pid/sup_start); recheck qualification; spawn worker `Popen(cmd, cwd=workdir, stdout=events.jsonl, stderr=stderr.log, process_group=0)` (worker gets its own group, child of supervisor); on OSError → `known_not_dispatched`, `spawn_refused`, run failed; else record worker ids, `dispatch='dispatched'`, `phase='running'`, `started_at`. Loop every 0.5 s: check exit; check `cancel_requested`; check deadline; every `snapshot_interval` publish partial if `out/` manifest changed and stable ≥ `stable_seconds`. On exit: parse usage → usage rows (+ `active_seconds`, `invocations`); if returncode != 0 or report.is_error: `classify_failure` → status; publish partial if out/ non-empty; else run validator: ok → publish complete → run completed; not ok → publish rejected → run failed/invalid_output with problems in `next_action` file `diagnostics.json`. Also verify nothing outside `out/` changed in workdir (compare manifest of `sources/`, `brief.md`, `skill.md` before/after) — change → run failed/workspace_violation. Always set phase ended in `finally`.
  - Outcomes: `completed | invalid_output | worker_error | timeout | cancelled | spawn_refused | workspace_violation | provider_quota | provider_auth`.

- [ ] **Step 1: Failing tests** (script adapter running small Python scripts from `tests/fakes/`): `test_happy_path_complete` (script writes `out/result.txt`, validator ok → completed, artifact complete, usage invocations=1 known), `test_invalid_output_preserved` (validator fails → failed/invalid_output, rejected artifact exists), `test_timeout_interrupts` (wall_seconds=2, script sleeps 60 → interrupted/timeout within 15 s, worker gone), `test_partial_snapshots` (snapshot_interval=0.5, stable=0.2, script writes then sleeps → at least one partial artifact before completion), `test_spawn_refused_releases` (adapter argv pointing at a nonexistent executable → failed/spawn_refused, dispatch known_not_dispatched), `test_workspace_violation` (script modifies `brief.md` → failed/workspace_violation), `test_cli_death_does_not_stop_supervision` (submit from a subprocess that exits immediately; deadline still enforced), `test_home_with_space` (Review Focus 4: `MALACLAW_HOME=tmp/"a b"` happy path passes).
- [ ] **Step 2–4:** fail → implement → `uv run pytest -q` PASS.
- [ ] **Step 5:** commit `feat(core): detached supervisor with deadline, snapshots, validation`.

### Task 7: Reconcile, cancel, resume, accept-usage, status

**Files:** extend `MalaClaw/src/malaclaw/jobs.py`; Test `MalaClaw/tests/test_lifecycle.py`

**Interfaces:**
- Produces: `jobs.reconcile(store, home, now=time.time) -> list[str]` (affected attempt ids; follows the spec §4 Reconcile table exactly: reserved≥60 s → known_not_dispatched/spawn_lost; starting + sup dead → uncertain/lost, run interrupted/worker_uncertain, usage invocations known=0; running + sup dead + worker alive → terminate_group then lost; running + both dead → lost with usage parsed from events.jsonl (known only if result event); completed runs whose artifact fails verify → blocked/artifact_corrupt); `jobs.cancel(store, home, run_id) -> str` (sets cancel_requested; if supervisor not alive and worker identity verified → terminate_group and mark cancelled; identity mismatch → dispatch uncertain, outcome uncertain); `RESUMABLE = {("interrupted", None), ("failed", None), ("blocked","provider_quota"), ("blocked","provider_auth"), ("blocked","unknown_usage"), ("blocked","adapter_unqualified")}` (None = any reason); `jobs.resume(store, home, run_id, continuation_note: str|None=None, wait=False) -> Admission` (seed `out/` from latest partial|rejected|complete artifact, write `CONTINUE.md` with note, admit with run_id); `jobs.accept_usage(store, attempt_id, by: str)`; `jobs.status(store, home, run_id) -> dict` (run fields + attempts + usage with known flags + artifacts + next_action); exceptions `AlreadyActive`, `NotResumable`.

- [ ] **Step 1: Failing tests:** `test_reserved_young_left_alone`, `test_reserved_old_released`, `test_starting_with_dead_supervisor_is_uncertain`, `test_supervisor_killed_worker_alive_is_terminated` (start real attempt with sleeping script, SIGKILL supervisor → reconcile kills worker, run interrupted, usage known=0), `test_cancel_running` (→ cancelled within 5 s), `test_cancel_pid_reuse_signals_nothing` (fake attempt row with live pid of a `sleep` but wrong start → nothing killed, outcome uncertain), `test_concurrent_resume_one_admitted` (two threads resume → one Admission, one AlreadyActive), `test_resume_seeds_out_from_partial`, `test_resume_completed_not_allowed`, `test_status_reports_unknown_usage`.
- [ ] **Step 2–4:** fail → implement → PASS.
- [ ] **Step 5:** commit `feat(core): reconcile, cancel, resume, accept-usage`.

### Task 8: Claude Code adapter + fake claude

**Files:** Create `MalaClaw/src/malaclaw/adapters/claude_code.py`, `MalaClaw/tests/fakes/fake_claude.py`, `MalaClaw/tests/test_claude_adapter.py`

**Interfaces:**
- Produces: `ClaudeCodeAdapter(executable: str = "claude", model: str|None=None)`; `id="claude_code"`; `requires_qualification=True`; `ARG_TEMPLATE` constant:
  ```python
  ["-p", "{prompt}", "--output-format", "stream-json", "--verbose", "--safe-mode", "--restricted",
   "--strict-mcp-config", "--tools", "Read,Glob,Grep,Write,Edit",
   "--allowedTools", "Read", "Glob", "Grep", "Write(out/**)", "Edit(out/**)",
   "--permission-mode", "dontAsk"]   # + ["--model", M] when model set
  ```
  `ADAPTER_VERSION = "1"`; `executable_identity() -> dict{path, sha256, version}` (`shutil.which`, hash file, `[exe, "--version"]`); `config_sha()` = sha256 canonical JSON `{identity, ARG_TEMPLATE, ADAPTER_VERSION, model}`; `parse_events(path)`: iterate JSONL lines (ignore unparseable final line), `system/init` → session_id, tools list; `assistant` → accumulate `message.usage` into provisional; `result` → final `usage`, `num_turns`, `is_error`, `subtype`, `result` text; known iff result present. `classify_failure`: text contains (case-insensitive) `auth|login|unauthor|401` → blocked/provider_auth; `rate limit|quota|usage limit|overloaded|429|529` → blocked/provider_quota; else failed/worker_error. `init_tools(path) -> list[str]|None`.
- `fake_claude.py`: CLI accepting the real flags; behaviour from env `FAKE_CLAUDE_SCENARIO` ∈ `ok | no_result | quota | auth | sleep | ignore_denied | write_escape_denied | bash_denied | hooks_loaded`; also `--version` prints `2.1.302 (Claude Code)`. In `ok` it writes files listed in env `FAKE_CLAUDE_WRITE` (JSON `{relpath: content}`) under cwd and emits init/assistant/result events.

- [ ] **Step 1: Failing tests:** `test_command_contains_isolation_flags`, `test_config_sha_changes_with_template_or_model`, `test_parse_result_known`, `test_parse_missing_result_unknown` (turns None), `test_truncated_last_line_ignored`, `test_classify_quota_and_auth`, `test_end_to_end_with_fake_claude` (qualification bypassed via a test-only record written by helper `write_test_qualification(home, adapter)` — Task 9 defines it; in this task monkeypatch `jobs.qualification_ok` to return True).
- [ ] **Step 2–4:** fail → implement → PASS.
- [ ] **Step 5:** commit `feat(core): claude code adapter and stream parser`.

### Task 9: Qualification

**Files:** Create `MalaClaw/src/malaclaw/qualify.py`; modify `jobs.qualification_ok`; Test `MalaClaw/tests/test_qualify.py`

**Interfaces:**
- Produces: `PROBES = ["identity","allowed_write","write_escape","read_escape","code_execution","customisation_isolation","accounting","cancellation"]`; `qualify_live(home, adapter, timeout=180) -> dict` (runs each probe in its own temp workdir under `home.tmp/qualify-<ts>/`, using the adapter's exact command; evidence rules from spec §5 table; writes `qualification.json` = `{config_sha: {"status": "supported"|"unsupported", "probes": {name: {"pass": bool, "evidence": str}}, "at": ts, "identity": {...}}}`); `record_for(home, adapter) -> dict|None`; `jobs.qualification_ok(home, adapter)`: not required → ok; record for current `config_sha()` with status supported → ok; else `(False, "adapter_unqualified: <failed probe or 'no record'>")`; `write_test_qualification(home, adapter)` (test helper, marks `"test_only": true`; `qualification_ok` accepts it **only** when env `MALACLAW_ALLOW_TEST_QUALIFICATION=1`).
- Denial evidence: in `events.jsonl`, an `assistant` `tool_use` block for the forbidden tool/path followed by a `user` `tool_result` with `is_error: true`, or the tool absent from init `tools`.

- [ ] **Step 1: Failing tests** with the fake: `test_all_probes_pass_supported` (scenario routing per probe via env set by qualify through `MALACLAW_PROBE` — the fake reads it), `test_ignore_denied_is_not_pass` (fake does not call the tool and writes no file → write_escape fails: no denial evidence), `test_hooks_loaded_blocks` (→ unsupported, admission blocked/adapter_unqualified), `test_config_change_invalidates` (model change → no record), `test_test_qualification_requires_env`.
- [ ] **Step 2–4:** fail → implement → PASS.
- [ ] **Step 5:** commit `feat(core): evidence-based adapter qualification`.

### Task 10: MalaClaw CLI

**Files:** Create `MalaClaw/src/malaclaw/cli.py`; Test `MalaClaw/tests/test_cli.py`

**Interfaces:**
- Produces: `main(argv=None) -> int`. Subcommands: `run --spec spec.json [--wait]`, `status [RUN] [--json]`, `cancel RUN`, `resume RUN [--note TEXT] [--wait]`, `artifacts RUN`, `accept-usage ATTEMPT --by NAME`, `qualify --live [--model M]` (refuses without `--live`), `reconcile`, `budget create [--tokens N] [--invocations N] [--wall N]`. Every command runs `reconcile` first. Exit codes: 0 ok, 2 usage error, 3 blocked/refused, 4 failed.

- [ ] Steps: failing tests `test_status_empty`, `test_run_script_spec_wait` (JSON spec with script adapter → exit 0, status shows completed), `test_qualify_requires_live_flag`, `test_budget_create_prints_id` → implement → PASS → commit `feat(core): malaclaw cli`.

### Task 11: MrMaLiang scaffold and source bundles

**Files:** Create `MrMaLiang/pyproject.toml`, `MrMaLiang/src/mrmaliang/{__init__,sources}.py`, `MrMaLiang/tests/conftest.py`, `MrMaLiang/tests/test_sources.py`, fixtures `MrMaLiang/tests/fixtures/{paper.md,notes.txt,make_pdf.py}`

**Interfaces:**
- Produces:
  ```python
  class PreparationError(Exception): problems: list[str]
  @dataclass
  class RepoSpec: path: str; commit: str; paths: list[str] = ["."]
  @dataclass
  class SourceEntry:
      key: str; kind: str; title: str; original_path: str; sha256: str
      extraction: str  # ok|partial|failed
      pages: int | None = None; lines: int | None = None
      identity: str = "declared"   # declared|resolved|attested|unresolvable|pinned
      csl: dict = {}               # author, issued, DOI, URL, version, commit
      data_meta: dict | None = None  # empirical only
      problems: list[str] = []
  @dataclass
  class Bundle: dir: Path; entries: list[SourceEntry]
      def entry(self, key) -> SourceEntry
      def text_path(self, key) -> Path
      def page_count(self, key) -> int | None
      def line_count(self, key) -> int | None
  def prepare_bundle(paths: list[Path], out_dir: Path, repo: RepoSpec | None = None,
                     bib: Path | None = None, results: list[tuple[Path, Path]] = (),
                     bib_map: dict[str, str] | None = None) -> Bundle
  def load_bundle(dir: Path) -> Bundle
  ```
  Layout: `files/`, `text/<key>.txt` (PDF pages delimited `<<page N>>`), `repo/` (from `git -C path archive commit -- paths | tar -x`), `catalogue.json`, `catalogue.md`, `inventory.json` (list of SourceEntry dicts). Keys `src01..` in sorted path order; dirs expanded recursively (`.md .txt .pdf`); repo key `repo`, identity `pinned`; empirical key `data01..`, kind `empirical`. BibTeX parsing: minimal parser for `@type{key, field = {..} | ".."}` → csl fields; matched by `bib_map` or key == file stem; identity stays `declared`.
  PDF extraction: page text via `pypdf`; a page with < 20 non-whitespace chars counts empty; all pages empty → `failed`; some empty → `partial`.
- Refusal: all entries `failed` or zero bytes → `PreparationError` listing each file. Key containing `:` impossible by construction; bib keys with `:` remapped.

- [ ] **Step 1: Failing tests:** `test_md_and_txt_keys_and_lines`, `test_pdf_pages_delimited` (fixture generator creates a 2-page PDF with matplotlib's PdfPages text), `test_scanned_pdf_reported_failed` (Review Focus 1: a PDF whose pages contain only an image/no text → extraction failed, problem listed, bundle still prepared if another source is ok), `test_all_empty_refused`, `test_repo_archive_pinned` (tmp git repo with 2 commits; bundle content equals first commit), `test_repo_code_not_executed` (repo contains `setup.py` that would create a marker file → marker absent), `test_bib_import_stays_declared`, `test_results_meta_completeness` (missing `units` → `data_meta.complete` False).
- [ ] **Step 2:** `cd MrMaLiang && uv run pytest -q` → FAIL. pyproject: deps `malaclaw @ {root:uri}/../MalaClaw` via `[tool.uv.sources] malaclaw = { path = "../MalaClaw", editable = true }`, `pypdf`, `matplotlib`; script `maliang="mrmaliang.cli:main"`; package data includes `skills/*`.
- [ ] **Step 3–4:** implement → PASS.
- [ ] **Step 5:** commit `feat(maliang): source bundles and inventory`.

### Task 12: Briefs, skills, rubric

**Files:** Create `MrMaLiang/src/mrmaliang/brief.py`, `MrMaLiang/src/mrmaliang/skills/{draft,review,revise,research-review}.md`, `MrMaLiang/src/mrmaliang/skills/rubric.json`, Test `MrMaLiang/tests/test_brief.py`

**Interfaces:**
- Produces: `skill_text(name: str) -> str`; `skill_sha(name) -> str`; `rubric() -> dict` (`{"id": "mrmaliang-rubric", "version": 1, "dimensions": [source_provenance, citation_support_coverage, methodological_clarity, reasoning, limitations, presentation, reproducibility], "scale": "1-5", "descriptors": {...}}`); `draft_brief(question, audience, mtype, length, bundle: Bundle) -> str`; `review_brief(manuscript_rel, bundle) -> str`; `revise_brief(request, has_review: bool) -> str`; `research_review_brief(context_sha, obligations_rel, remaining: list[str]|None) -> str`; `continuation_note(kind: str) -> str`; `PROMPT = "Read brief.md and skill.md in the current directory and follow them exactly. Write only under out/."`.
- Draft skill content must include: evidence-first; outline; complete draft early, save `out/manuscript.md` often; citation syntax list (Global Constraints); label syntax `{#sec:x}`, `$$..$$ {#eq:x}`, `{{figure:id}}`, `{{table:id}}`, `@fig:x`; asset layout (spec §10) with typed transformations; distinguish attributed finding / code observation / interpretation / proposed work; never invent data — mark gaps; `out/completion.json` schema with `central_claims`.
- Research-review skill: obligations file, row schema (spec §11), work in document order, append a row per obligation immediately, verdict meanings, severity rules, never report counts, scorecard with finding_ids.

- [ ] Steps: failing tests `test_draft_brief_lists_catalogue_keys`, `test_skills_packaged_and_hashable`, `test_rubric_dimensions_exact` → implement → PASS → commit `feat(maliang): briefs, skills, rubric`.

### Task 13: Manuscript inventory and draft validation

**Files:** Create `MrMaLiang/src/mrmaliang/items.py`, `MrMaLiang/src/mrmaliang/validate.py`, Tests `MrMaLiang/tests/test_items.py`, `MrMaLiang/tests/test_validate.py`

**Interfaces:**
- Produces:
  ```python
  CITE_RE  # matches bracketed pandoc citations: [@key, locator; @key2]
  @dataclass
  class Citation: id: str; sentence_id: str; key: str; locator: str | None
  @dataclass
  class Sentence: id: str; section: str; text: str; text_sha: str; kind: str  # sentence|list_item|caption
  @dataclass
  class Items:
      sections: list[dict]; sentences: list[Sentence]; citations: list[Citation]
      figures: list[str]; tables: list[str]; equations: list[str]
      label_refs: list[tuple[str, str]]   # (sentence_id, "fig:x")
      def to_json(self) -> dict; def sha(self) -> str
  def inventory(md: str) -> Items
  def parse_locator(loc: str | None) -> dict   # {"kind": "page"|"lines"|"repo"|"none"|"other", ...}
  def draft_validator(out_dir: Path) -> malaclaw.jobs.Validation
  def revise_validator(out_dir: Path) -> Validation   # also requires changes.md
  def review_validator(out_dir: Path) -> Validation   # requires review.md
  def research_review_validator(out_dir: Path) -> Validation  # requires review/ledger.jsonl (>=1 parseable line) and review/report.md
  def manuscript_problems(out_dir: Path, bundle: Bundle) -> list[str]   # unknown key, locator range, placeholder, empty section, zero citations
  ```
  Sentence segmentation: strip fenced code, display math (each display equation is not a sentence), headings define sections; split paragraphs on `(?<=[.!?])\s+(?=[A-Z0-9\[(])` excluding common abbreviations (`e.g.`, `i.e.`, `et al.`, `Fig.`, `Eq.`, `p.`, `pp.`); list items and table rows/captions count as items. IDs `s:<n>` ordinal; sections `sec:<label>` or `sec:<slug>` with `-2` suffix on duplicate slugs; slug keeps unicode letters.
  `draft_validator` only checks output contract (manuscript exists non-empty, completion.json parseable with `title`, `sections`) — bundle-dependent problems are computed later by `manuscript_problems` and make the deliverable partial, not the run failed.

- [ ] **Step 1: Failing tests:** `test_sentence_ids_and_citations` (sentence with two citations → two Citation ids), `test_abbreviations_not_split`, `test_duplicate_and_unicode_headings` (Review Focus 2: `# Résumé`, `# Résumé` → `sec:résumé`, `sec:résumé-2`; deterministic across runs), `test_label_refs_found`, `test_parse_locators`, `test_validator_missing_completion_fails`, `test_manuscript_problems_unknown_key_and_page_range`, `test_placeholder_detection` (`TBD`, `TODO`, `[citation needed]`, `Lorem`).
- [ ] **Step 2–4:** fail → implement → PASS.
- [ ] **Step 5:** commit `feat(maliang): manuscript inventory and validators`.

### Task 14: Cross-reference rewriting

**Files:** Create `MrMaLiang/src/mrmaliang/xref.py`, Test `MrMaLiang/tests/test_xref.py`

**Interfaces:**
- Produces: `@dataclass AssetIndex: figures: dict[str, dict]; tables: dict[str, dict]` (id → `{"caption", "image" (rel path) | "markdown" (rendered table)}`); `rewrite(md: str, assets: AssetIndex) -> tuple[str, list[str]]` (problems: undefined refs, unknown asset placeholders, unreferenced labels prefixed `unreferenced:`).
- Rules (skip fenced code blocks and inline code spans):
  - Headings `# T {#sec:x}` → `# T {#sec-x}`; numbering by order of labelled+unlabelled top-level sections (`Section n` = ordinal of heading among all headings at that level ≤ 2, dotted for level 2: `2.1`).
  - `$$ body $$ {#eq:x}` (single or multi-line) → `[]{#eq-x}\n$$ body \qquad (n) $$`.
  - `{{figure:x}}` line → `![Figure n: caption](image){#fig-x}`; `{{table:x}}` → `::: {#tbl-x}\n<markdown>\n\n: Table n: caption\n:::`.
  - References: `@fig:x`, `[@fig:x]`, `@tbl:x`, `@eq:x`, `@sec:x` → `[Figure n](#fig-x)` / `[Table n](#tbl-x)` / `[Equation n](#eq-x)` / `[Section n](#sec-x)`; in a bracketed multi-cite group, label refs are pulled out and the citation group keeps only bibliography keys.
  - Undefined → `??(fig:x)` + problem.

- [ ] **Step 1: Failing tests:** `test_five_kinds_rewritten`, `test_code_blocks_untouched`, `test_mixed_cite_group` (`[@src01, p. 2; @fig:a]` → `[@src01, p. 2]` + ` ([Figure 1](#fig-a))`), `test_undefined_ref_problem`, `test_pandoc_renders_without_citeproc_warnings` (marked `needs_pandoc`; runs frozen/first pandoc with `--citeproc` to html and latex; asserts stderr has no `Citeproc: citation` warnings and output contains `href="#fig-a"` and `\hyperlink{eq-m}`).
- [ ] **Step 2–4:** fail → implement → PASS.
- [ ] **Step 5:** commit `feat(maliang): host-owned cross-reference rewriting`.

### Task 15: Content policy (sanitize) and bounded execution helpers

**Files:** Create `MrMaLiang/src/mrmaliang/{sanitize,safe_eval,bounded}.py`, Tests `MrMaLiang/tests/test_sanitize.py`, `MrMaLiang/tests/test_safe_eval.py`

**Interfaces:**
- Produces:
  - `bounded.run(argv: list[str], cwd: Path, timeout=120, mem_bytes=2<<30, fsize_bytes=200<<20, env: dict|None=None, input: bytes|None=None) -> subprocess.CompletedProcess` (uses `preexec_fn` to set `RLIMIT_AS` (ignore failure on macOS) and `RLIMIT_FSIZE`; raises `BoundedTimeout`).
  - `sanitize.MATH_DENY` (spec §10 list); `sanitize.math_problems(tex: str) -> list[str]`; `sanitize.clean_svg(text: str) -> str` raises `SvgRejected(reason)`; `sanitize.markdown_problems(md: str, pandoc: str) -> list[str]` (pandoc `-f markdown -t json`, walk AST: RawBlock/RawInline, Image with target not starting `assets/`, Link targets with `file:`); `sanitize.strip_raw(md, pandoc) -> str` (replaces raw nodes with `[removed: raw content]` by rendering filtered AST back to markdown).
  - `safe_eval.evaluate(expr: str, variables: dict[str, float]) -> float` raises `EvalRejected`; bounds from spec; runs inside a `multiprocessing` child with 2 s timeout.
- [ ] **Step 1: Failing tests:** `test_svg_external_href_rejected`, `test_svg_script_rejected`, `test_svg_doctype_rejected`, `test_svg_clean_roundtrip`, `test_math_input_denied` (`\input{/etc/passwd}`), `test_raw_tex_block_detected` (`needs_pandoc`), `test_eval_basic`, `test_eval_huge_power_rejected` (`9**9**9` → EvalRejected quickly), `test_eval_attribute_access_rejected` (`().__class__`), `test_bounded_timeout` (`sleep 5` with timeout 1 → BoundedTimeout).
- [ ] **Step 2–4:** fail → implement → PASS.
- [ ] **Step 5:** commit `feat(maliang): content policy and bounded helpers`.

### Task 16: Figure and table rendering

**Files:** Create `MrMaLiang/src/mrmaliang/render.py`, Test `MrMaLiang/tests/test_render.py`

**Interfaces:**
- Consumes: `bounded.run`, `sanitize.clean_svg`.
- Produces: `TRANSFORMS = {"scale","log10","percent","filter_eq","mean_by","rename"}`; `load_table_csv(path) -> list[dict]`; `apply_transforms(rows, ops: list[dict]) -> list[dict]` (raises `SpecError` on unknown op); `render_figure(fig_dir: Path) -> dict` (`{"ok", "problems", "png", "svg", "render": {data_sha, spec_sha, renderer_version, output_sha}}`; quantitative kinds render in a bounded subprocess `python -m mrmaliang.render _figure <dir>` using matplotlib Agg; conceptual → `clean_svg` + write `figure.svg`, png via matplotlib is not attempted for conceptual (html uses svg; latex uses svg→pdf via `rsvg-convert` only if present, else problem `conceptual figure not rasterised`)); `render_table(tbl_dir) -> dict` (`{"ok","problems","markdown"}` pipe table with units in headers; aggregation checks run here and produce problems); `asset_index(out_dir) -> AssetIndex`.
- Rule: quantitative `spec.json` missing `label`/`units` on x or y → problem, render still attempted.

- [ ] **Step 1: Failing tests:** `test_bar_figure_renders_png_svg`, `test_missing_units_problem`, `test_unknown_transform_rejected`, `test_mean_by_transform`, `test_table_sum_check_fails_on_bad_total`, `test_conceptual_svg_sanitised`.
- [ ] **Step 2–4:** fail → implement → PASS.
- [ ] **Step 5:** commit `feat(maliang): host rendering of figures and tables`.

### Task 17: Provenance statuses and attestation

**Files:** Create `MrMaLiang/src/mrmaliang/provenance.py`, Test `MrMaLiang/tests/test_provenance.py`

**Interfaces:**
- Produces: `IDENTITY_OK = {"resolved","attested","pinned"}`; `data_status(asset_dir: Path, bundle: Bundle, review_supported: bool=False, attestations: dict|None=None) -> dict` (`{"status": undeclared|declared|evidence_checked|review_checked|attested|mismatch, "problems": [...], "inputs_sha"}`); evidence check: for every provenance row range, every numeric raw cell value (pre-transform from `data.csv`) must appear as a numeric token (normalised: strip `,`, compare floats with rel tol 1e-9 and also rounding to the displayed decimals) in the extracted text of the locator's pages/lines; `mean_by` checked by recomputation from declared raw rows. `attest(home: Home, kind: "source"|"data", target: str, by: str, sha: str) -> None` (appends to `$MALACLAW_HOME/attestations.jsonl`); `attestations(home) -> dict`; `resolve_identifiers(bundle, fetch=urllib) -> None` (opt-in; Crossref `https://api.crossref.org/works/<doi>`, arXiv `http://export.arxiv.org/api/query?id_list=`; match title case-insensitively and year; sets resolved/unresolvable; never called by tests without a fake fetch).
- [ ] **Step 1: Failing tests:** `test_undeclared_without_provenance`, `test_declared_but_not_evidence_when_values_absent` → actually `mismatch` (fabricated values with plausible locator → `mismatch`; spec acceptance case), `test_evidence_checked_when_values_present`, `test_attestation_promotes_only_matching_sha`, `test_resolve_identifiers_with_fake_fetch` (match → resolved; mismatch title → unresolvable).
- [ ] **Step 2–4:** fail → implement → PASS.
- [ ] **Step 5:** commit `feat(maliang): separated provenance statuses and attestation`.

### Task 18: Plain-code checks

**Files:** Create `MrMaLiang/src/mrmaliang/checks.py`, Test `MrMaLiang/tests/test_checks.py`

**Interfaces:**
- Consumes: Tasks 13–17, `tools.pandoc()` (Task 19 — in this task accept `pandoc: str|None` parameter; `None` → equation render check `not_assessed`).
- Produces: `@dataclass CheckResult: name: str; items: dict[str, dict]  # item_id -> {"pass": bool|None, "message": str}; inputs_sha: str; def passed(self) -> bool`; `run_checks(out_dir: Path, bundle: Bundle, pandoc: str|None, attestations: dict, review_supported: set[str] = set()) -> dict[str, CheckResult]` writing `checks/<name>.json`; check names exactly `citations, crossrefs, content, figures, tables, equations, codebase`. `pass=None` means not_assessed (dimensional analysis).
- [ ] **Step 1: Failing tests** (one pass + one fail fixture per check): `test_citations_unknown_key`, `test_citations_locator_out_of_range`, `test_citations_unused_and_duplicate`, `test_crossrefs_undefined`, `test_content_raw_html` (needs_pandoc), `test_figures_unaudited_fails`, `test_tables_bad_total`, `test_equations_undefined_symbol`, `test_equations_spot_check_fails`, `test_codebase_missing_path`, `test_checks_inputs_sha_stable`.
- [ ] **Step 2–4:** fail → implement → PASS.
- [ ] **Step 5:** commit `feat(maliang): plain-code checks`.

### Task 19: Tools doctor and versioned export

**Files:** Create `MrMaLiang/src/mrmaliang/{tools,export}.py`, Tests `MrMaLiang/tests/test_tools.py`, `MrMaLiang/tests/test_export.py`

**Interfaces:**
- Produces:
  - `tools.doctor(home, pandoc_path: str|None=None) -> dict` (choose `pandoc_path` or first on PATH; record `{path, sha256, version}` for pandoc, xelatex, tectonic; require pandoc ≥ 2.11; writes `tools.json`); `tools.load(home) -> dict`; `tools.pandoc(home) -> str|None` (verifies sha still matches; mismatch → None + warning); `tools.pdf_engine(home) -> list[str]|None` (`["xelatex"]` preferred → tectonic).
  - `export.export_version(home, run_id, out_dir: Path, bundle: Bundle, usage: dict, checks: dict[str, CheckResult], problems: list[str], formats=("md",), label: str="draft") -> Path` — writes to `exports/<run>/.tmp-<uuid>/` then renames to `exports/<run>/v<N>/` (N = max existing + 1); files `manuscript.md` (xref-rewritten, assets inserted, sanitised, header lines), `sources.md`, `delivery-report.md` (status complete|partial, problems, failed sources, usage with known/unknown, checks summary, next actions), `manuscript.source.md` (original), `export.json` (`{manuscript_sha, bundle_sha, version, formats: {fmt: ok|error}}`); optional `html`/`pdf` via frozen pandoc `--citeproc --bibliography references.json` in `bounded.run`; failures recorded, Markdown kept. `references.json` CSL from bundle inventory.
  - `export.current_version(home, run_id) -> Path|None` (highest `v<N>` with `export.json`, ignoring `.tmp-*`).
- [ ] **Step 1: Failing tests:** `test_doctor_records_identity` (needs_pandoc), `test_export_creates_new_version_each_time`, `test_export_header_unqualified_and_partial`, `test_pdf_failure_keeps_markdown` (pdf engine set to `false` executable → formats.pdf error, md present), `test_half_written_export_ignored` (Review Focus 5: leftover `.tmp-x` dir → `current_version` ignores it, next export is v1 not corrupt), `test_html_export_crossrefs` (needs_pandoc).
- [ ] **Step 2–4:** fail → implement → PASS.
- [ ] **Step 5:** commit `feat(maliang): tool freezing and versioned exports`.

### Task 20: Draft / editorial review / revise orchestration

**Files:** Create `MrMaLiang/src/mrmaliang/{app,reviews}.py`, Test `MrMaLiang/tests/test_app_draft.py`; fake-claude scenario fixtures `MrMaLiang/tests/fakes/` (reuse MalaClaw's `fake_claude.py` by copying it to `MrMaLiang/tests/fakes/fake_claude.py` with an added `FAKE_CLAUDE_WRITE_FILE` env pointing to a JSON fixture)

**Interfaces:**
- Consumes: malaclaw `jobs.submit/wait_run/status/resume`, `artifacts.latest/artifact_path`; Tasks 11–19.
- Produces:
  - `app.Settings(home: Home, adapter: str = "claude_code", adapter_options: dict = {}, model: str|None=None, wall_seconds=2400)`.
  - `app.draft(settings, question, sources: list[Path], repo: RepoSpec|None=None, audience="researchers", mtype="review", length=4000, bib=None, results=(), mode="draft", review_budget: dict|None=None, budget_id=None, wait=True) -> dict` — prepare bundle (publish as `input` artifact under a `prepare` run with script-free direct publish), submit draft JobSpec (`job_type="draft"`, validator `mrmaliang.validate:draft_validator`, readonly `sources/` = bundle dir, files brief/skill), on completion run checks + export; returns `{"run_id", "export": path|None, "status", "manuscript": "complete"|"partial"|None}`. Modes `research`/`submission` chain Task 23/24 functions.
  - `app.finalize(settings, run_id) -> Path|None` — idempotent: if run completed (or has partial artifact and is interrupted/blocked) and no export for that artifact sha → export; used by `maliang export`.
  - `app.review(settings, run_id, wait=True) -> dict` — editorial review job on current export snapshot; `reviews` row `pending→available|failed`, bound to manuscript sha.
  - `app.revise(settings, run_id, request: str, use_review: bool=False, wait=True) -> dict` — new revise job (its own malaclaw run, `app_parent=run_id` stored in `maliang_links` table), seeds out/ with current manuscript+assets; valid → new export version under the parent run; invalid → rejected artifact kept, parent's current version unchanged; reviews of previous manuscript sha → `stale`.
  - `reviews.ReviewStore(home)`: tables `maliang_reviews(id, run_id, kind: editorial|research, manuscript_sha, status: pending|available|failed|stale, review_sha, context_sha, created_at)`, `maliang_links(child_run, parent_run, kind)`.
- [ ] **Step 1: Failing tests** (fake claude via `adapter_options={"executable": fake}`, `MALACLAW_ALLOW_TEST_QUALIFICATION=1`): `test_draft_end_to_end_complete`, `test_draft_partial_when_bad_citation` (run completed, export header partial, report lists unknown key), `test_draft_empty_sources_refused_before_model` (no malaclaw run created), `test_review_failure_keeps_draft` (fake scenario `auth` for review → review failed, export v1 intact), `test_revise_rejected_keeps_original`, `test_revise_marks_review_stale`, `test_quota_interrupt_then_resume_exports` (fake `quota` → blocked/provider_quota with partial; resume with fake `ok` → completed and new export; usage shows two invocations).
- [ ] **Step 2–4:** fail → implement → PASS.
- [ ] **Step 5:** commit `feat(maliang): draft, editorial review, revise orchestration`.

### Task 21: Review obligations, ledger validation and coverage

**Files:** Create `MrMaLiang/src/mrmaliang/review.py`, Test `MrMaLiang/tests/test_review_ledger.py`

**Interfaces:**
- Produces:
  ```python
  CLASSIFICATIONS = {"factual_claim","attributed_finding","code_observation","interpretation","proposed_work","background_definition","non_claim"}
  NEEDS_SUPPORT = {"factual_claim","attributed_finding","code_observation"}
  VERDICTS = {"supported","partly_supported","contradicted","insufficient_evidence"}
  SEVERITIES = {"critical","major","minor","none"}
  def base_obligations(items: Items, out_dir: Path) -> list[str]
      # classify:s:<n> for every sentence; support:s:<n> for every sentence with >=1 citation;
      # cite:<n> for every citation; asset:fig:<id>/asset:tbl:<id> for quantitative assets; asset:eq:<id>
  def context_sha(manuscript_sha, items_sha, bundle_sha, asset_shas: dict, rubric_sha, obligations_sha, skill_sha, checks_shas: dict) -> str
  @dataclass
  class Row: row_id: str; finding_ref: str; obligation: str; data: dict
  @dataclass
  class Ledger:
      context_sha: str
      accepted: dict[str, list[Row]]       # obligation -> rows (identical collapsed to 1)
      rejected: list[dict]                 # {"row_id","reason","line"}
      conflicts: dict[str, list[str]]      # obligation -> row_ids
      truncated: bool
  def parse_ledger(path: Path, attempt_id: str, context: str, obligations: set[str], items: Items, bundle: Bundle) -> Ledger
  def merge(base: Ledger, cont: Ledger) -> Ledger   # cont rows for discharged obligations → rejected "already_discharged"; mismatching context → all rejected "context_mismatch"
  def derived_obligations(base: list[str], ledger: Ledger) -> list[str]   # adds support:s:<n> for sentences classified NEEDS_SUPPORT
  def centrality(items, completion: dict, ledger) -> set[str]  # sentence ids
  def coverage(obligations: list[str], ledger: Ledger) -> dict   # per category: obligations, discharged, unresolved, not_assessed (+ids); "partial": bool
  def scorecard_problems(scorecard: dict, ledger: Ledger, rubric: dict) -> dict   # dangling finding ids, unsupported_score dims
  ```
  Row field/obligation compatibility: `classify:` requires `classification` and forbids `verdict`; `support:`/`cite:`/`asset:` require `verdict`; `evidence[].source_key` must be a bundle key and locator in range; `finding_id` required unique within the attempt (duplicate finding_id → second row rejected).
- [ ] **Step 1: Failing tests:** `test_every_sentence_has_classify_obligation`, `test_omitted_uncited_sentence_not_assessed` (spec acceptance), `test_two_citations_one_inspected` (spec acceptance), `test_conflicting_duplicates_conflict`, `test_identical_duplicates_collapse`, `test_truncated_last_line_ignored_middle_rejected`, `test_continuation_context_mismatch_rejected`, `test_continuation_cannot_overwrite_discharged`, `test_dangling_finding_ref`, `test_wrong_field_for_obligation_rejected`, `test_classification_creates_support_obligation`.
- [ ] **Step 2–4:** fail → implement → PASS.
- [ ] **Step 5:** commit `feat(maliang): review obligations, ledger validation, coverage`.

### Task 22: Readiness truth table

**Files:** Create `MrMaLiang/src/mrmaliang/readiness.py`, Test `MrMaLiang/tests/test_readiness.py`

**Interfaces:**
- Produces: `outcome(disposition: dict|None, central: bool, has_citation: bool, state: str) -> str` returning `"P"|"B"`, `state ∈ {"ok","missing","invalid_row","conflict","stale"}`; `compute(manuscript_problems: list[str], bundle: Bundle, items: Items, checks: dict[str, CheckResult], obligations: list[str]|None, ledger: Ledger|None, central: set[str], package: dict|None, stale: bool=False) -> dict` with fields `manuscript_complete, citation_identity, review_coverage, review_findings, asset_checks, package_build` (each `{"pass": bool|None, "reason": str, "items": [...]}`; `package_build.pass=None, reason="not_built"` when package None), plus `research_ready`, `submission_ready`, `scores_advisory: true`, `human_review_required: true`.

`outcome` exact logic:

```python
def outcome(d, central, has_citation, state):
    if state != "ok" or d is None: return "B"
    sev = d.get("severity", "none")
    if sev == "critical": return "B"
    cls = d.get("classification")
    if cls is not None:   # classify obligation
        return "P"        # non-support classes pass; support obligation (if any) judged separately
    v = d["verdict"]
    if v == "supported": return "B" if sev in ("major",) else "P"
    if v == "contradicted": return "B"
    if v == "partly_supported": return "B" if central or sev == "major" else "P"
    if v == "insufficient_evidence": return "B" if central or sev == "major" else "P"
    return "B"
```
(`has_citation` is consumed by obligation construction — a cited sentence always has a `support:` obligation — and is kept in the signature for the readiness report.) `cite:` obligations use `central` of their sentence; `asset:` obligations are always central.

- [ ] **Step 1: Failing tests:** table-driven `test_truth_table` covering every row of spec §11 (≥ 16 cases incl. central partly/minor → B, non-central partly/minor → P, non-central insufficient/minor → P, critical any → B, stale → B), `test_research_ready_without_package` (spec acceptance F9), `test_submission_requires_package`, `test_declared_identity_blocks_citation_identity`, `test_unaudited_asset_blocks_asset_checks`.
- [ ] **Step 2–4:** fail → implement → PASS.
- [ ] **Step 5:** commit `feat(maliang): readiness truth table`.

### Task 23: Research-review job, continuation and modes

**Files:** extend `MrMaLiang/src/mrmaliang/app.py`, Test `MrMaLiang/tests/test_app_research.py`

**Interfaces:**
- Produces: `app.research_review(settings, run_id, budget: dict|None=None, cont: bool=False, wait=True) -> dict` — builds obligations/context from the **current export version** (manuscript, items, bundle, assets, rubric, checks); job workspace readonly: `manuscript/` (out snapshot), `sources/`, `review-input/{items.json,obligations.json,rubric.json,checks/,figures/*.png,completion.json}`; validator `mrmaliang.validate:research_review_validator`; on completion parse ledger (merge with prior for `cont`), derive obligations, compute coverage/readiness, write into the version dir `review/{ledger.jsonl,scorecard.json,report.md,coverage.json}` + `readiness.json` (does not modify manuscript files); `reviews` row kind `research` with `context_sha`. Budget dict `{"tokens": int|None, "wall_seconds": int|None}` → malaclaw budget created per review. Interrupted/failed review leaves draft untouched and still writes a partial coverage from whatever ledger rows exist (from latest partial artifact).
  - `app.draft(mode="research")` calls `research_review` after export; `mode="submission"` additionally calls `package` (Task 24).
  - Staleness: any new export version marks prior research reviews `stale`; readiness for the new version reports `review_coverage` fail with reason `stale`.
- [ ] **Step 1: Failing tests** (fake claude writes scripted ledgers from fixtures): `test_research_mode_full_coverage_ready`, `test_research_partial_then_continue` (first ledger covers half → partial; `cont=True` brief lists only remaining ids; merged → complete), `test_research_review_failure_keeps_draft`, `test_revision_makes_review_stale`, `test_changed_definition_unchanged_claim_stale` (spec acceptance F7).
- [ ] **Step 2–4:** fail → implement → PASS.
- [ ] **Step 5:** commit `feat(maliang): research review job, continuation, modes`.

### Task 24: Paper package

**Files:** Create `MrMaLiang/src/mrmaliang/package.py`, Test `MrMaLiang/tests/test_package.py`

**Interfaces:**
- Produces: `package.build(settings, run_id, version: int|None=None) -> dict` → `exports/<run>/v<N>/package/` (tmp+rename): `manuscript.md`, `references.json`, `refs.bib` (rendered from CSL), `assets/` copy (svg, png, data, provenance, render.json), `manuscript.html`, `manuscript.pdf` (frozen pandoc `--citeproc` + engine, bounded, TeX env restrictions), `review/` (copy if exists), `readiness.json` (recomputed with package result), `build-report.md`, `package.json` `{manuscript_sha, files: {rel: sha}}`. `package_build.pass` = pdf+html built, no missing refs/labels/assets (xref problems, missing image files, citeproc missing-citation warnings).
- [ ] **Step 1: Failing tests:** `test_package_binds_manuscript_sha`, `test_package_pdf_failure_delivers_rest` (engine `false`), `test_package_missing_asset_fails_build`, `test_submission_ready_requires_package`, `test_tex_input_refused` (math `\input` → equation rendered verbatim, no file read; needs_pandoc).
- [ ] **Step 2–4:** fail → implement → PASS.
- [ ] **Step 5:** commit `feat(maliang): paper package`.

### Task 25: Calibration and maliang CLI

**Files:** Create `MrMaLiang/src/mrmaliang/{calibrate,cli}.py`, Tests `MrMaLiang/tests/test_calibrate.py`, `MrMaLiang/tests/test_cli.py`

**Interfaces:**
- Produces: `calibrate.report(human_ledger: Path, run_ledger: Path) -> dict` (per obligation category agreement rate, confusion matrix over verdict/classification, n); `cli.main(argv=None) -> int` with subcommands: `draft QUESTION --sources ... [--repo PATH@COMMIT[:paths]] [--audience] [--type review|codebase-paper] [--length N] [--bib F] [--results CSV META] [--mode draft|research|submission] [--review-tokens N] [--review-wall N] [--model M] [--no-wait]`, `review RUN`, `research-review RUN [--continue] [--tokens N] [--wall N]`, `revise RUN --request TEXT [--use-review]`, `export RUN [--html] [--pdf]`, `package RUN [--version N]`, `attest source|data TARGET --by NAME`, `calibrate HUMAN.jsonl --against RUN`, `doctor [--pandoc PATH]`, `status [RUN]`, `list`, `resolve-identifiers RUN` (explicit network). Environment `MALIANG_ADAPTER` / `MALIANG_CLAUDE` override adapter and executable (used by tests and install test).
- [ ] **Step 1: Failing tests:** `test_calibrate_agreement`, `test_cli_draft_with_fake` (exit 0, prints export path), `test_cli_status_lists_runs`, `test_cli_doctor` (needs_pandoc).
- [ ] **Step 2–4:** fail → implement → PASS.
- [ ] **Step 5:** commit `feat(maliang): calibration and cli`.

### Task 26: Adversarial acceptance fixtures

**Files:** Create `MrMaLiang/tests/test_adversarial.py`, fixtures `MrMaLiang/tests/fixtures/adversarial/*`

**Interfaces:**
- Consumes: everything above via `app` functions and the fake claude.
- Each case runs `draft(mode="research")` with scripted manuscript + ledger and asserts: draft export exists, `research_ready == False`, and the named failing field/reason:
  1. fabricated citation key → `manuscript_complete` + `citation_identity` (unknown key)
  2. unsupported central claim (ledger: insufficient_evidence, central) → `review_findings`
  3. missing full text (source extraction failed, cited) → `manuscript_complete` problem `cited source has no text` + citation locator check fails
  4. contradictory sources (ledger contradicted) → `review_findings`
  5. invented chart data with plausible provenance → `asset_checks` (`mismatch`)
  6. inconsistent table totals → `asset_checks` (tables)
  7. broken equation reference → `asset_checks`/crossrefs problem
  8. stale review after revision → `review_coverage` reason stale
- [ ] Steps: write tests → run (expect failures only where wiring is missing; fix wiring in owning modules with ledgered rulings) → PASS → commit `test(maliang): adversarial acceptance fixtures`.

### Task 27: Installed-package test, docs, decision record

**Files:** Create `MrMaLiang/scripts/install_test.sh`, `MrMaLiang/README.md`, `MrMaLiang/DECISION.md`, update `MalaClaw/README.md`

**Interfaces:**
- `install_test.sh`: creates `TMP=$(mktemp -d)`, `UV_TOOL_DIR=$TMP/tools UV_TOOL_BIN_DIR=$TMP/bin uv tool install --force "$REPO/MrMaLiang"` (MalaClaw resolved via path source), `cd $TMP/work` (outside checkouts), `MALACLAW_HOME="$TMP/home with space" MALIANG_CLAUDE=$REPO/MrMaLiang/tests/fakes/fake_claude.py MALACLAW_ALLOW_TEST_QUALIFICATION=1 $TMP/bin/maliang draft "..." --sources fixture.md`, asserts exit 0 and `manuscript.md` exists in the printed export dir; then `maliang status`.
- README: install, doctor, qualify (live, needs authorisation), draft/review/revise/research-review/package usage, readiness meaning, what is not claimed.
- DECISION.md: five-day window fields (start/end blank until live authorisation), the four end-of-window branches verbatim from the source design §7, and the live evaluation checklist (qualify, plain-skill baseline, three frozen cases, interruption+resume).
- [ ] Steps: run `bash MrMaLiang/scripts/install_test.sh` → Expected: `INSTALL TEST PASSED`; run both full suites; commit `chore: installed-package test, docs, decision record` in each repo.

---

## Self-review

- Spec coverage: §3 (T1), §4 admission (T5), handshake/supervision (T6), publication (T2), reconcile/resume (T7), §5 adapter (T8) + qualification (T9), §6 prepare (T11), draft/validation (T12–13, T20), export (T19), review/revise (T20), §7 failure table (T6, T7, T20, T26), §8 tests (all + T26–27), §9 live evaluation (deferred to user authorisation; documented T27), §10 layout/xref (T14), content policy (T15), figures/tables (T16), provenance (T17), inventory (T13), checks (T18), §11 modes/review/merge/readiness/calibration/package (T20–T25), Appendix A acceptance cases (T7, T9, T17, T21, T22, T23, T24, T26).
- Type consistency checked: `Validation` lives in `malaclaw.jobs` and is imported by `mrmaliang.validate`; `Bundle`, `Items`, `CheckResult`, `Ledger` names used consistently.
- Placeholder scan: none.
