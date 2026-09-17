# Recovering a run that accepted uncertified evidence

For a run started before deterministic evidence certification existed.

The defect: `source_evidence_extract`'s repair validator wrote
`evidence/validated-source-evidence.json` as a side effect while reading
artifacts the stage never declared. When `sources/semantic-screening.json`
was absent it caught the `ENOENT`, skipped the write, and still reported a
pass. A downstream `required_output_exists` check then saw a stale or absent
history and let the run continue to drafting on evidence nothing had
certified.

A run affected by this may have a manuscript whose citations are not backed
by validated excerpts. **Do not patch the history by hand**, and do not
rename fields to make a gate pass: the point of the repair is that the
evidence is re-derived from the source text, not that the file parses.

## 1. Preserve the failed run

```bash
cp -a <workspace> <workspace>.pre-certification
```

Keep it. It is the only record of what the run actually did, and the
provenance comparison in step 3 needs it.

## 2. Find the earliest invalid producer

```bash
cd <workspace>
malaclaw flow diagnose          # situation, artifact, failed contract, next actions
cat reports/source-evidence-repair.md
cat reports/evidence-depth-finalization.md
```

Look for a source-evidence repair report that says `Status: pass` while
`sources/semantic-screening.json` is missing or older than
`evidence/source-packets.json`. That is the boundary where uncertified
evidence entered.

```bash
ls -la sources/semantic-screening.json evidence/source-packets.json evidence/validated-source-evidence.json
```

## 3. Regenerate certified history from verified inputs

Certification re-reads every excerpt against the retrieved full text. It does
not trust the previous history, and it does not trust the extraction stage's
own validator run.

```bash
longwrite certify-source-evidence .   # or: longwrite research certify-source-evidence .
cat reports/source-evidence-certification.md
```

Read the report before doing anything else. It tells you:

- how many packets were certified this round;
- how many were carried forward from earlier rounds;
- which were **refused**, and why — an excerpt not present in the retrieved
  text is a claim the manuscript cannot support;
- which were **invalidated** because the underlying source changed after the
  evidence was recorded;
- how many pre-certification entries were retained without provenance.

A refused packet is not a problem to work around. It means the manuscript
cites something the source does not say.

## 4. Re-finalize and re-check sufficiency

```bash
longwrite research finalize-evidence-depth . --without-citation-plan
longwrite research assert-evidence-sufficiency .
```

If `assert-evidence-sufficiency` fails, the honest outcome is that this
corpus cannot support the paper. The supported responses are in
`reports/evidence-sufficiency.md`: widen the search plan or taxonomy, allow
more full-text retrieval, lower the evidence-depth target, or supply
references directly. Relaxing the excerpt contract is not one of them.

## 5. Decide how to continue

`flow migrate` is documented for **additive** manifest updates. Certification
adds a stage and changes an existing stage's declared outputs, which is a
contract change, not an additive one. Do not assume `migrate` can adopt it.

```bash
malaclaw flow migrate --dry-run     # inspect; do not apply on a refusal
```

If it refuses, create a fresh version-pinned run and reuse only inputs you
have explicitly validated:

```bash
maliang init <new-workspace> --template paper.survey --topic "<same topic>"
cp <workspace>/evidence/validated-source-evidence.json <new-workspace>/evidence/
cd <new-workspace>
longwrite research certify-source-evidence .   # re-verifies everything copied
longwrite check .
```

Copying the history is safe **because** certification re-verifies it against
the full text present in the new workspace. Anything that no longer holds is
dropped and named in the report. Do not copy `sources/classified_sources.jsonl`
or a draft: those are outputs of the uncertified state.

## What not to do

- Do not hand-edit `evidence/validated-source-evidence.json`. It has a
  published JSON Schema and the engine validates it, but a structurally valid
  file full of unverified claims is precisely the failure being repaired.
- Do not pass `--force-regenerate` to `longwrite sync` to clear a conflict you
  have not read. The conflict is telling you a generated file contains
  something the brief does not.
- Do not re-run the extraction stage hoping for a different result when the
  inputs have not changed. The engine now refuses this explicitly
  (`repeated_deterministic_failure`) for deterministic stages, and for a model
  stage it is still the wrong move: change the inputs or the contract.
