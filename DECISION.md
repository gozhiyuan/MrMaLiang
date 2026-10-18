# Five-day decision record

Source: `greenfield-malaclaw-mrmaliang-design.md` §7. The window covers the draft path and persistence
milestones; the scientific layer (spec §10–11) is part of overall success but not of the window.

| Field | Value |
|---|---|
| Implementation (offline candidate) completed | 2026-10-17 |
| Live authorisation granted | _pending_ |
| Window start | _set when live evaluation is authorised_ |
| Window end | _start + 5 working days; not rolled forward automatically_ |
| Decision | _pending_ |

## Status of the offline candidate

- MalaClaw v2 and MrMaLiang v2 implemented with fake-CLI tests and an installed-package test.
- **Not yet proven:** real Claude Code qualification, real manuscript quality, real interruption/resume.
  Fixtures are not live evidence.

## Live evaluation checklist (each step needs its own explicit authorisation and limits)

1. `malaclaw qualify --live` against the installed Claude Code build.
2. Plain-skill baseline: `claude -p` with `skills/draft.md` on the same bundle, matched model/limits.
3. Three frozen cases, each with input size, desired output and allowance stated in advance:
   supplied literature; a pinned codebase; incomplete/conflicting evidence.
4. One deliberate interruption + `maliang resume`; verify no replay of completed jobs and intact accounting.
5. Human check of central claims, citations, limitations, observation vs. proposal.

## End-of-window rules (verbatim intent from the design)

- Installed path qualified and usable manuscripts on the agreed cases → continue with this product.
- Delivery works but optional review/revision unfinished → drafting-only candidate; do not claim the rest.
- Real integration or delivery unproven → pause and document the exact blocker.
- No live authorisation → report an offline candidate only; do not substitute fixtures for live evidence.
