# Five-day decision record

Source: `greenfield-malaclaw-mrmaliang-design.md` §7. The window covers the draft path and persistence
milestones; the scientific layer (spec §10–11) is part of overall success but not of the window.

| Field | Value |
|---|---|
| Implementation started (design's window start) | 2026-10-17 |
| First offline candidate | 2026-10-17 (MalaClaw `2511296`, MrMaLiang `4c86231`) |
| Implementation review received | 2026-10-17 (nine confirmed defects R1–R9) |
| Corrected offline candidate | 2026-10-18 (MalaClaw `4ce1491`, MrMaLiang see `docs/verification/2026-10-18-offline-candidate.md`) |
| Live authorisation granted | _pending_ |
| Live evaluation window | _not started; requires a separate prospective decision_ |
| Follow-up review | 2026-10-18: sign-off withheld; F01–F07 + incomplete T14 |
| Follow-up fixes | 2026-10-18: F01–F07 fixed, E01 evaluation preparation (see `docs/verification/2026-10-18-followup.md`) |
| Live-readiness review | 2026-10-18: G01–G06 (guardian inspection failure; runner qualification, allowance, model, timeout; nested manifests) |
| Live-readiness fixes | 2026-10-18: G01–G06 fixed (see `docs/verification/2026-10-18-live-readiness.md`) |
| Decision | _pending (current status: ready to seek authorisation for qualification + one small codebase draft; literature case deferred)_ |

**Window note.** The source design starts its five-working-day window at implementation, which was 2026-10-17. This
record previously said the window starts at live authorisation. Both are recorded here. Implementation and the
review repair took two calendar days. The live evaluation window has **not** been started or silently restarted.
If a new window is needed, it is a separate prospective decision with its own dates and allowance.

## Status of the offline candidate

- MalaClaw v2 and MrMaLiang v2 are implemented. All nine reviewed defects are fixed with owning tests, and the
  installed journeys pass with a fake model. See `docs/verification/2026-10-18-offline-candidate.md`.
- `evaluation/manifest.json` is a **draft**. The codebase and conflicting cases are frozen and dry-run
  (`evaluation/dry_run.sh`). The literature inputs, model and all numeric allowances are **pending**, and
  `evaluation/AUTHORIZATION.json` does not exist, so live runs are refused. Grant schema:
  `evaluation/AUTHORIZATION.example.json`; reservations are durable and never replenished.
- **Not yet proven:** real Claude Code qualification, real manuscript usefulness, real interruption and resume,
  and the supported size envelope. Fixtures are not live evidence.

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
