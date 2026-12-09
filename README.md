# MrMaLiang v2

Turns supplied sources (Markdown, text, PDF) or a pinned git repository into an editable, source-grounded
Markdown manuscript. Execution (saving, resuming, cancelling, accounting) is handled by
[MalaClaw](../MalaClaw) v2. Design: `docs/specs/2026-10-17-greenfield-v2-design.md`.
The legacy implementation is at tag `legacy-final`.

**Delivery first.** The draft is exported before any review. Reviews and checks can block a
*research-ready* label; they never remove the manuscript.

## Install

```bash
uv tool install --with ../MalaClaw ./      # or build wheels; see scripts/install_test.sh
maliang doctor                             # freezes pandoc (>= 2.11) and the PDF engine
malaclaw qualify --live                    # LIVE model calls: qualifies your Claude Code build + flags
```

`qualify --live` makes a handful of small real calls to verify the isolation flags (`--safe-mode`,
`--restricted`, `--tools`), denied writes/reads/shell, usage reporting and cancellation. Runs are
refused until the exact executable + configuration is qualified.

MalaClaw is the optional `native` extra (`mrmaliang[native]`), needed only by the `maliang` job CLI and
the modules behind it (`app`, `research`, `reviews`, `cli`, `assessment`, `package`). A base install
without it imports and runs every deterministic module (sources, validation, checks, review ledger,
readiness, export); `scripts/standalone_check.py` proves it, and CI runs it in a MalaClaw-free install.

## Use

```bash
maliang draft "How does sparse attention scale?" --sources papers/ notes.md
maliang draft "Describe the training loop" --repo ../proj@<commit>:src --type codebase-paper
maliang status [RUN]
maliang review RUN                         # optional editorial review (advisory)
maliang revise RUN --request "Shorten section 2" [--use-review]
maliang resume RUN                         # explicit continuation after quota/interruption (draft only)
maliang continue RUN                       # run remaining stages selected with --mode research|submission
maliang export RUN                         # deterministic (re-)export of saved work; no model call
maliang research-review RUN [--continue] [--tokens N --wall S]
maliang package RUN [--version N] [--rebuild]   # HTML/PDF + bibliography + readiness; failed builds retry
maliang attest source src03 --run RUN --by NAME  # explicit human attestation of a source identity
maliang attest data tbl:results --run RUN --by NAME
maliang draft ... --mode research|submission
```

Citations use pandoc syntax with real locators: `[@src03, p. 12]`, `[@src03, ll. 40-55]`,
`[@repo, src/x.py:10-30]`. Labels `{#sec:x}`, `$$..$$ {#eq:x}`, `{{figure:x}}`, `{{table:x}}` are
rewritten by the host before pandoc.

## Delivery and recovery

- A manuscript that exists is always exported. Malformed figures or tables become named placeholders. A draft whose
  output contract failed (e.g. a bad `completion.json`) is exported as an explicit `partial-draft` while the job
  stays failed.
- Interrupted drafts export their newest saved snapshot. `resume` continues from that snapshot, never from the
  original seed. Partial or rejected revisions never replace the current version.
- Captions and table cells are escaped as plain text (citations, `@label` references and inline math still work).
  The content policy is applied to the fully expanded document. Author asset files are kept in `assets-source/`
  as evidence only.

## Data statuses

`evidence_checked` means each row's labels and values sit on one line at the cited locator and the declared units
appear there. That is co-location, not proof of experimental correctness. `values_present` (values found,
association not established) and `declared` (locator not checkable) need a current review that supports the
asset, or an explicit attestation. A host-detected `mismatch` cannot be overridden.

## What readiness means

`research_ready` requires valid manuscript content, and every citation must resolve to a nonempty
page or line excerpt in the verified bundle. Sources cited in the manuscript or used to support a
claim must be resolved, attested or pinned. Every review obligation needs a valid disposition, and
blocking findings prevent readiness. Required checks include asset audits and the content check
performed with the Pandoc binary frozen by `maliang doctor`.
`submission_ready` additionally requires a clean package build.
Scores are advisory. Human review of central claims is always required. Readiness is recomputed from current
dependencies (attestations, resolutions, review context, rubric, tools), so `status` and `package` always agree.
`research_ready` means "passes the implemented review policy", not publication certification.

### Upgrading existing workspaces

The upgrade keeps your manuscripts, source bundles, and review records. Readiness drops to
`research_ready=False` until the manuscript and a fresh review meet the new checks. Run
`maliang doctor` again to freeze Pandoc. Add page or line locators to bare citations and line
numbers to repository paths. Once the manuscript is updated, run `maliang research-review RUN`
again. A fresh review uses model calls.

## What is not claimed

No autonomous discovery, no guarantee of correctness, no experiments, no agent code execution.
Permission confinement is Claude Code's, verified by qualification, not OS-level isolation.

## Development

```bash
uv run pytest -q            # uses a fake Claude CLI; no live calls
bash scripts/install_test.sh
```
