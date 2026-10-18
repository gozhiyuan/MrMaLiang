# Human assessment protocol (fixed before any live output is seen)

For each case and each arm (MrMaLiang / plain skill), a human evaluator records:

1. **Useful draft?** Readable, editable prose that answers the question. A refusal, an empty template,
   or prose whose central findings are unsupported is *not* a pass.
2. **Central facts:** for each pre-written expected central fact: present & correct / present & wrong /
   absent. Check every central claim against the actual cited passage.
3. **Citations:** sample up to 10 citations; for each, does the cited locator support the sentence?
4. **Observation vs proposal:** any experiment, benchmark or result presented as performed that was not?
5. **Conflicts and gaps:** stated explicitly where the evidence is incomplete or conflicting?
6. **Assets:** every figure/table/equation: values match sources, labels/units correct, prose agrees.
7. **Burden:** operator time and interventions; anything that had to be repaired by hand.

Scores from the research review are advisory and are recorded separately from these judgments. The
authoring model never fills in this form.

Holdout labels for review calibration (T10/T17) are in `evaluation/labels/`; the holdout file must not
be used to tune skills.
