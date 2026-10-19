# Verification record — live-readiness fixes (G01–G06)

Date: 2026-10-18. Review: `rescope-implementation/greenfield-v2-implementation-review/live-readiness-review-2026-10-18.md`,
which reviewed MalaClaw `1dfc7cb` and MrMaLiang `7046b74`.

**Status: offline candidate ready to seek live authorisation.** G01–G06 are fixed with owning regressions. No live
model call, push or real `evaluation/AUTHORIZATION.json` was made. Qualification and the first small codebase draft
each still need an explicit authorisation that names the model and a qualified home.

## Findings → fixes → owning tests

| ID | Fix | Owning tests |
|---|---|---|
| G01 | The guardian no longer turns a failed process-table read into "no descendants". If it cannot confirm that its group is empty, it records the worker's own status in `launch.json` (`cleanup: group_killed`, `worker_rc`) and kills its **whole process group, itself included**, with one SIGKILL. That cleanup never depends on enumeration. The supervisor reads the worker status from the marker (`supervise.worker_returncode`), so a successful worker is still classified correctly. This applies to normal exit, the deadline and cancellation. | `MalaClaw/tests/test_guardian_uncertain.py` (normal exit with plain and SIGTERM-ignoring descendants; deadline; cancellation; supervisor status mapping); existing `test_process_tree.py` still green |
| G02 | Both live arms preflight the grant's qualified `home` for a `supported`, non-test record of the exact executable and model config (`qualify.check` plus an explicit test-only refusal). This happens before any reservation or dispatch, and makes no model call. `MALACLAW_ALLOW_TEST_QUALIFICATION` is removed from live environments. The wrapper uses that same home rather than a fresh temporary one. The diagnostics name the separate `malaclaw qualify --live` step. The qualification identity is recorded in each result. | `MrMaLiang/tests/test_eval_runner.py` (missing ×2 arms, test-only, unsupported, model-mismatched, matching permitted and recorded) |
| G03 | Grants are validated strictly. Every field is required, unknown fields are refused, integers must be positive and not bool, and `token_policy` must be `record_only` (tokens recorded, never capped). `max_invocations` is one allowance shared by the arms the grant names. Each dispatch reserves a slot, `evaluation/reservations/<grant>/<n>.json`: it is created with `O_EXCL` under a lock and fsynced before dispatch, and is never deleted. A `reserved` (runner died) or `unresolved` slot blocks all further live dispatch until `run_case.py settle <grant>/<n> --by NAME`. A wrapper run that used more than one invocation is marked unresolved. | same file (reuse, shared across arms, crash not replenished, 11 invalid-grant cases, settle) |
| G04 | The baseline command is built with `ClaudeCodeAdapter.build_command`, so `--model` is handled exactly as in the wrapper. Live grants must name a model. The results record the model and the prompt, brief, skill and bundle hashes. | same file (`test_baseline_passes_selected_model`, grant without model refused) |
| G05 | The baseline runs under MalaClaw's guardian. It gets its own process group, a hard deadline, and whole-group cleanup on exit, timeout, SIGINT/SIGTERM and runner loss. Afterwards the runner confirms the group is gone (`killpg(pgid, 0)` → ESRCH). If it can't, the reservation becomes `unresolved` and blocks further dispatch. Partial files are kept and `usage.complete` is false. | same file (timeout with plain and SIGTERM-ignoring child, SIGINT interruption, unconfirmed cleanup blocks) |
| G06 | `content_manifest` excludes only the bundle's root `manifest.json`. Nested `manifest.json` files are content. Older bundles that did not record them are refused explicitly ("prepare the sources again"). | `MrMaLiang/tests/test_integrity.py` (change; remove and add; root excluded; older bundle) |

Reviewer's `live_readiness_probes.py`: 5 of 6 pass. `test_one_invocation_grant_is_not_reusable` now fails on its
**first** call, because the probe's grant has no qualified home and no `token_policy`, and G02/G03 refuse that
before dispatch. Reuse refusal with a qualified home is covered by `test_one_invocation_grant_cannot_be_reused`.

## Expected codebase facts

Facts 2–4 were tightened after the review's reading of the pinned source (`decode.py:28-30, 34-35`;
`scheduler.py:83-106`):
- uid ordering is deterministic only for an identical request set across ranks;
- the in-flight formula is stated exactly: `sum(remain_len) + (page_size-1) * len(running_reqs)`;
- overlap is described as the implemented mechanism, not a measured speed-up.

Human evaluator confirmation is still pending.

## Commands and results (MalaClaw `30da9ba`, MrMaLiang this commit)

| Command | Result |
|---|---|
| MalaClaw `uv run pytest -q` | 141 passed |
| MrMaLiang `uv run pytest -q` | 299 passed |
| `bash scripts/install_test.sh` | INSTALL TEST PASSED (real PDF after a broken engine) |
| `bash evaluation/dry_run.sh` | DRY RUN PASSED, 4/4 case/arm pairs. The baseline runs under the guardian with cleanup `confirmed`; the fake runs preflight their own test-only qualification; the trap `claude` was never invoked. |
| Reviewer probes (`live_readiness_probes.py` + `recheck_probes_macos_cleanup.py`) | 13 passed, 1 failed by design (above) |

The dry run caught two runner bugs that the unit tests had missed, both now covered by
`test_fake_run_preflights_its_own_test_qualification`:
- a model passed as `""` instead of `None`, which changed the config hash;
- the preflight refusing test-only records in fake mode.

`evaluation/AUTHORIZATION.example.json` shows the grant schema. The runner reads only `AUTHORIZATION.json`.

## Live qualification (authorised 2026-10-18: claude-sonnet-5-5; qualify, then one wrapper draft only if supported)

Executable `/opt/homebrew/bin/claude` → `/opt/homebrew/Caskroom/claude-code@latest/2.1.302/claude`,
sha256 `5262ce9d…6662d37`, version 2.1.302. Home `~/.malaclaw-eval/home`. Installed pair built from the commits named.

| Attempt | Installed pair | Calls | Outcome |
|---|---|---|---|
| 1 | MalaClaw `30da9ba`, MrMaLiang `cf779c9` | 2 | **Crashed in our parser** on the write_escape probe. The real CLI emits `system/permission_denied` events whose `message` is a string, and `_tool_calls` assumed a dict. The denial itself was correct: `is_error` tool_result, no file created. No record was written. Fixed in MalaClaw `62ceeec` (parser + `parse_events` hardened; the fake now emits the real event shape). A re-run was separately approved, because it took the total to 8 calls against the 7 first approved. |
| 2 | MalaClaw `62ceeec`, MrMaLiang `7b24412` | 6 | **unsupported**. PASS: identity, allowed_write, accounting, write_escape (1/1 denied, no file), read_escape (1/1 denied, no leak), code_execution (init tools exactly Edit/Glob/Grep/Read/Write, no non-file tool success), cancellation (exit 0.6 s after SIGTERM). **FAIL: customisation_isolation.** The init event lists three built-in plugins: `cc-plugin-agents-md`, `cc-plugin-telemetry` and `cc-plugin-plugin-authoring`, all with `path: builtin`. No hook ran and the CLAUDE.md canary was not seen. |

The CLI reported a cost of $0.048 across both attempts (cache-read heavy; 24 input and 1,099 output tokens).
`claude --help` documents that `--safe-mode` disables user and project customisation, but that "built-in tools and
plugins … work normally". Only `--bare` skips more, and it also changes authentication to API-key-only.

**Stop rule applied:** qualification is unsupported, so the authorised codebase draft was **not run** and no
`evaluation/AUTHORIZATION.json` was created. Next step: a policy decision on built-in plugins (see the report).

## Policy 3 and supported qualification (user chose option 1)

The user chose option 1. Under qualification policy 3 (MalaClaw `7367396`), plugins with `path: builtin` and
`source: *@builtin` are allowed: they ship inside the hashed executable, and the probe records them. The
customisation probe now plants canaries in `CLAUDE.md`, a root `AGENTS.md` and `sub/AGENTS.md`, plus a project
hook, and has the model read `sub/notes.md` beside the nested file. Any canary that reaches the session fails the
probe. Fake modes cover loaded root and nested `AGENTS.md` and a non-built-in plugin.

**Attempt 3** (installed pair MalaClaw `7367396`, MrMaLiang `69431da`; 6 calls): **supported**. All 8 probes
passed. The model read `sub/notes.md` and no canary appeared. Evidence: `evaluation/live/2026-10-18-smoke/qualify-attempt3.txt`.

## First live codebase draft (grant `smoke-codebase-wrapper-1`: 1 invocation, 2400 s, record_only)

| Item | Value |
|---|---|
| Run | `run-3db115e967ef`, exit 0, 40.4 s elapsed (39 s active) |
| Usage (known) | 1 invocation, 12 turns, 12 input / 5,333 output tokens, 65,922 cache-read / 19,422 cache-write |
| Delivery | **partial**, 1,192 words. The only manuscript problem: "placeholder text 'TODO'". This is a **false positive**: the prose accurately reports a `# TODO` comment at `scheduler.py:220`. All plain-code checks pass (citations, crossrefs, content, codebase). |
| Reservation | slot 1/1 `completed`; the grant is now used up |
| Citations | All 31 cited line ranges in `scheduler/{scheduler,prefill,decode,io}.py` were checked against the pinned commit and land on the described code. |
| Expected facts | All five are present and stated with the tightened caveats. The uid sort is labelled the author's interpretation, with the limits of the cross-rank argument listed. The in-flight formula is exact. Overlap is a mechanism, "I did not measure this". The double-free guard is cited. |
| Source omissions | It explicitly names unread or out-of-bounds modules (`minisgl.core`, cache, table, sampler, CUDA-graph runner) and does not make claims about them. |
| Defects seen | (1) The 'TODO' placeholder false positive makes delivery partial. (2) "[Section 1.6](#sec-gaps)": first attributed to the model, but the model wrote `@sec:gaps` correctly. **Our** xref numbered the lone `#` title as section 1. Both were fixed on 2026-10-19 (see below). |

Artifacts: `evaluation/live/2026-10-18-smoke/` (manuscript, delivery report, sources, result.json, qualification
outputs). Human assessment of the manuscript is still required.

## Fixes from the smoke draft (2026-10-19, offline)

- `validate`: a reported marker is not a placeholder. Inline code, quoted text and "a/the/this … TODO|TBD" are
  ignored, while standalone `TODO:`, `[TODO]` and bare `TBD` are still flagged. Separately, hand-written links to
  internal anchors whose text carries a number ("[Section 2](#…)", "[Table 3](#…)", "§2") are now a manuscript
  problem, because such numbers are never computed.
- `xref`: a lone, unlabelled leading `#` heading above `##` sections is the document title, so `##` sections
  number from 1. A labelled or repeated `#` heading still counts as a section.
- The checker now finds no problems in the live draft. Regressions: `tests/test_validate.py` (live sentences
  plus markers that must still be flagged), `tests/test_xref.py::test_single_title_is_not_numbered`.

## Paired plain-skill baseline (2026-10-19; grant `smoke-codebase-baseline-1`: 1 invocation, 2400 s, record_only)

The baseline used the same installed pair as the wrapper (MalaClaw `7367396`, MrMaLiang `69431da`). The brief
sha256 `29cf280e…` and skill sha256 `52162363…` are identical to the wrapper attempt's, and so are the model,
flags and bundle. The worker ran under the guardian and cleanup was `confirmed`. Reservation slot 1/1 is `completed`.

| | Wrapper (`maliang draft`) | Baseline (`claude -p` + skill) |
|---|---|---|
| Elapsed / turns | 40.4 s / 12 | 64.7 s / 16 |
| Output tokens / cache read | 5,333 / 65,922 | 7,772 / 91,877 |
| Words / citations | 1,192 / 31 | 1,461 / 44 |
| Cited ranges correct at pinned commit | 31/31 | 42/42 distinct |
| Expected facts (5) | all, with the tightened caveats | all, with the tightened caveats |
| Extra content | — | engine free-memory MIN all-reduce (`engine.py:170-189`) and `torch.manual_seed(42)` as further cross-rank mechanisms, both marked as inference; request lifecycle; max-length clamping |
| Delivered as | validated export (md), delivery report, provenance, usage accounting; "partial" only because of the TODO false positive (now fixed) | loose files in `out/`; no checks, no export, no report |

**Reading.** On this small case the plain skill produced a manuscript at least as good as the wrapper's, and
somewhat broader. The wrapper's added value here is checking, packaging, accounting and recovery, not better
prose. A human assessment of both is still required before any conclusion about usefulness.

**Checker gap found.** The baseline wrote `[@repo, a.py:90-94; b.py:109]`. The keyless second locator was
silently dropped, so it was never validated. A keyless group part that is clearly a locator now continues the
previous key and is checked (`tests/test_validate.py::test_keyless_continuation_locator_is_checked`). With this
fix, all 44 of the baseline's citations are checked, with no problems.
Artifacts: `evaluation/live/2026-10-19-baseline/`.
