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

## Use

```bash
maliang draft "How does sparse attention scale?" --sources papers/ notes.md
maliang draft "Describe the training loop" --repo ../proj@<commit>:src --type codebase-paper
maliang status [RUN]
maliang review RUN                         # optional editorial review (advisory)
maliang revise RUN --request "Shorten section 2" [--use-review]
maliang resume RUN                         # explicit continuation after quota/interruption
maliang research-review RUN [--continue] [--tokens N --wall S]
maliang package RUN                        # HTML/PDF + bibliography + readiness
maliang attest source src03 --run RUN --by NAME
maliang draft ... --mode research|submission
```

Citations use pandoc syntax with real locators: `[@src03, p. 12]`, `[@src03, ll. 40-55]`,
`[@repo, src/x.py:10-30]`. Labels `{#sec:x}`, `$$..$$ {#eq:x}`, `{{figure:x}}`, `{{table:x}}` are
rewritten by the host before pandoc.

## What readiness means

`research_ready` requires: no manuscript validation problems; every citation resolves and every cited
source identity is resolved, attested or pinned; every review obligation (every sentence classified,
every citation and asset judged) has a valid disposition; no blocking finding in the truth table; all
asset checks pass with audited data. `submission_ready` additionally requires a clean package build.
Scores are advisory. Human review of central claims is always required.

## What is not claimed

No autonomous discovery, no guarantee of correctness, no experiments, no agent code execution.
Permission confinement is Claude Code's, verified by qualification, not OS-level isolation.

## Development

```bash
uv run pytest -q            # uses a fake Claude CLI; no live calls
bash scripts/install_test.sh
```
