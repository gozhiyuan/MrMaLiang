# Verification record — corrected offline candidate

Date: 2026-10-18. Work list: `rescope-implementation/greenfield-v2-remaining-work.md` (baseline MalaClaw
`2511296`, MrMaLiang `4c86231`).

**Historical record.** The follow-up review (`review-2026-10-18.md`) withheld sign-off and found F01–F07, which are now fixed — see `2026-10-18-followup.md`. Original disposition at the time:

**Disposition: corrected offline candidate.** T01–T14 are accepted offline. Live evidence (T15–T19) is
**pending authorisation**. Nothing here establishes native confinement, writing quality, live recovery, cost or
the old flagship scale.

## Commit pair

| Repo | Commit | Branch |
|---|---|---|
| MalaClaw | `4ce1491` | `main-v2` |
| MrMaLiang | `afd4f61` (+ this record) | `main-v2` |

## Environment (macOS only; Linux untested)

| Item | Identity |
|---|---|
| OS | macOS 14.6, arm64 |
| Python | 3.13.1 (Homebrew); `uv` 0.11.30 |
| Packages | malaclaw 2.0.0a1, mrmaliang 2.0.0a1, pypdf 6.21.0, matplotlib 3.11.2 |
| pandoc | tests prefer `/usr/local/bin/pandoc` 2.14.2; the install test uses the first one on PATH, `~/opt/anaconda3/bin/pandoc` 2.11 |
| PDF engine | `/Library/TeX/texbin/xelatex` (XeTeX, TeX Live 2021); `tectonic` present but not exercised |
| Claude Code | `/opt/homebrew/bin/claude` 2.1.302. Only `--version` and `--help` were run, which are metadata calls. No model call was made. |

## Commands and results

| Command | Result |
|---|---|
| `cd MalaClaw && uv run pytest -q` | 121 passed |
| `cd MrMaLiang && uv run pytest -q` | 240 passed (all with `MALACLAW_FORBID_REAL_CLAUDE=1`) |
| `bash MrMaLiang/scripts/install_test.sh` | INSTALL TEST PASSED: wheels installed outside both checkouts with a state path containing a space. Journeys: asset-bearing draft; partial research review continued to complete coverage; revision interrupted by quota, then resumed; package failed with a broken PDF engine, then retried after `doctor` and produced a PDF. A trap `claude` on PATH was never invoked. |
| Historical `reproduce.py` | Stops at R1 because the worker never starts (the supervisor died before registration). The script asserts the old defective behaviour, so this failure is expected. Its cases are ported below with the desired behaviour asserted. |

Skips: none. HTML/PDF tests ran with real pandoc and xelatex.

## Reproduced defects R1–R9 → owning tests

| ID | Defect | Test(s) |
|---|---|---|
| R1 | A worker could start without a recorded identity, and a second attempt could then be admitted | MalaClaw `tests/test_startup.py` (death before launch, before registration, after registration; guardian deadline; exec failure; uncertain/settle; late end) |
| R2 | Budget history moved with `runs.budget_id` | MalaClaw `tests/test_budget_ownership.py` |
| R3 | The original seed overwrote the newer snapshot on resume | MalaClaw `tests/test_snapshot_resume.py`; MrMaLiang `tests/test_revision_resume.py`; install test |
| R4 | Event handler in a table cell was active in exported HTML | MrMaLiang `tests/test_content_policy.py`. 5 of 12 were verified RED on `4c86231`. |
| R5 | A citation in a table cell was not inventoried, giving false readiness | MrMaLiang `tests/test_inventory_assets.py` |
| R6 | A derived support obligation was rejected in the continuation | MrMaLiang `tests/test_continuation_derived.py` (public CLI) |
| R7 | A malformed asset spec crashed finalize | MrMaLiang `tests/test_asset_robustness.py` |
| R8 | A failed package was cached forever | MrMaLiang `tests/test_package_rebuild.py` |
| R9 | A supported asset review never promoted the data status | MrMaLiang `tests/test_assessment.py` |

## Additional defects found during this work

- The guardian could miss the supervisor's death if the supervisor exited before the guardian started. Fixed by passing the supervisor PID explicitly (T01).
- `finalize` matched exports by artifact hash only. Identical bytes saved first as partial and later completed returned the partial export (T12).
- The PDF showed the caption number twice ("Table 1: Table 1: …"), and table headers repeated a unit equal to the column name. Both were found by visual inspection of the acceptance PDF (T13).
- Partial research reviews were not marked stale after a revision (T13).
- `doctor` stored the resolved path of the PDF engine (`xetex`), which pandoc rejects (found during the first build).

## Visual inspection

The acceptance PDF (one page: two sections, a host-rendered table, a citation, cross-references) was rendered to PNG and inspected:
- The caption label appears once.
- Section and table references are resolved.
- The citation is rendered by citeproc.

The bibliography entry is minimal ("Results." n.d.) because the fixture source has no author or year metadata. That is a data limitation, not a rendering defect.

## Remaining limitations (offline)

- **Platform:** process-lifecycle semantics are tested on macOS only.
- **Provenance:** row association requires each row's labels and values on one source line. Legitimate multi-line source tables need a review or an attestation to count as audited.
- **Isolation:** Claude Code permission confinement is not OS isolation. The qualification probes have only been run against the fake CLI.
- **Labels:** the calibration labels in `evaluation/labels/` are constructed truth and still need human confirmation.
- **Scale:** the supported envelope is unmeasured. The default length is 4,000 words, which is not an established capacity.
