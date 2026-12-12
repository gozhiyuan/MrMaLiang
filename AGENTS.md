# AGENTS.md

## Project

MrMaLiang v2 is a Python application that turns supplied Markdown, text, PDFs,
or a pinned Git repository into an editable, source-grounded Markdown manuscript.
`maliang` is the CLI. MalaClaw handles durable job execution, resumption,
cancellation, and accounting. MrMaLiang exports the manuscript before review
and uses deterministic checks to determine readiness.

## Branch and development

- Branch from `origin/main-v2` and target `main-v2` in pull requests. Keep `main`
  for the legacy development line.
- Use Python 3.12 or newer and `uv`. The locked install uses `../MalaClaw`.
  This is a shared sibling folder next to the checkout.
  Verify it matches [CI's `MALACLAW_REF`](.github/workflows/ci.yml) before trusting
  local results. Report any mismatch and leave the shared folder untouched.
- For the full test run, put Pandoc 2.11 or newer and a PDF engine
  (`tectonic` or `xelatex`) on `PATH`.
  CI uses Python 3.13, Pandoc 3.14, and Tectonic 0.17.0.

Run from the repository root.

```bash
uv sync --locked
uv run --locked pytest -q -ra
bash scripts/install_test.sh
git diff --check HEAD
```

CI runs the first three commands. It fails on any pytest skip and requires
`pdf: ok` from the installed-wheel test. The wheel test installs both packages
into a temporary environment and resolves dependencies from their version
ranges. Both test paths use a fake Claude CLI, with live calls forbidden.
The project has no configured linter. `git diff --check HEAD` checks whitespace.

## Source layout

- `src/mrmaliang/cli.py` is the CLI entry point. `app.py` and `research.py`
  coordinate MalaClaw jobs. `skills/` contains the model instructions and rubric.
- `sources.py` and `brief.py` prepare inputs. `validate.py`, `checks.py`,
  `provenance.py`, `assessment.py`, and `readiness.py` validate outputs and evidence.
- `export.py`, `render.py`, and `package.py` produce manuscript exports and packages.
- The top-level `skills/` holds the research role skills that drive the standalone `mrmaliang` CLI.
  `scripts/offline_skill_rehearsal.py` rehearses them with a fake model; see `tests/test_skills.py`.
- `tests/` contains unit and CLI journey tests, with test data in `tests/fixtures/`
  and the fake Claude CLI in `tests/fakes/`.

## Validator contracts

- Keep the `mrmaliang.validate:<name>_validator` references in MalaClaw job
  specs stable. The draft, revise, review, and research-review hooks take an
  output directory and return `malaclaw.jobs.Validation`.
- `src/mrmaliang/contract/` ships the MalaClaw-facing `validators.json` manifest,
  JSON schemas, and examples as wheel data. Preserve validator names and
  exit-code/status mappings within a major version. Minor versions may only
  add optional fields, manifest entries, check IDs, or finding IDs. Consumers
  read the pinned files directly and run only entries marked `implemented: true`.
  See [the validator contract](docs/validator-contract.md) and
  `tests/test_validator_contract.py`.

Use synthetic fixtures. Keep secrets and real user data out of fixtures,
test output, commits, and pull requests.
