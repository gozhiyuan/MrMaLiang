# Offline rehearsal fixtures

Canned outputs for `scripts/offline_skill_rehearsal.py`. A deterministic fake model copies these files into
the rehearsal project instead of calling a model. The sources are `tests/fixtures/notes.txt` (`src01`) and
`tests/fixtures/paper.md` (`src02`), in the key order `prepare-sources` assigns.

- `author/draft/`: the seeded bad draft. Sentence 2 cites `ll. 40` of a five-line source, which
  `validate-manuscript` rejects, and it reports 97% where the source says 92.5%.
- `reviewer/review-1/claims.jsonl`: the reviewer's ledger for that draft. It marks sentence 2 and its
  citation as not supported, so `validate-claims` fails.
- `author/revise/`: the revision, with the figure and locator corrected, and `changes.md`.
- `reviewer/review-2/claims.jsonl`: the fresh review of the revision, with every obligation supported.

All content is synthetic.
