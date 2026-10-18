# Review calibration labels (constructed truth, pending human confirmation)

Each case is a tiny manuscript + sources whose correct dispositions are known by construction.
`labels.jsonl` rows follow the human-ledger format of `maliang calibrate`:
`{"obligation": "...", "verdict"|"classification": "...", "note": "..."}`.

- `tuning/` may be used while writing or adjusting skills.
- `holdout/` must not be read when tuning; use it only to measure the research review (T17).
- `human_confirmed: false` in `case.json` until a person has checked every label against the sources.

They cover: swapped labels/units, a valid locator from an unrelated source, partial support,
interpretation vs factual claim, proposed work presented as a result, and an uncited factual sentence.
Obligation IDs refer to `inventory(manuscript.md, out_dir)` of the case; recompute them if the
manuscript text changes.
