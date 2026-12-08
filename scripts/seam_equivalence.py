"""Run the manuscript, claim and readiness validators on fixed fixture cases and print their results as JSON.

Used to show that a refactor changes no validator result: run it once with the old source tree first on
PYTHONPATH and once with the new one, then compare the two files.

    PYTHONPATH=<old>/src python scripts/seam_equivalence.py run base.json --work WORK
    PYTHONPATH=<new>/src python scripts/seam_equivalence.py run head.json --work WORK
    python scripts/seam_equivalence.py compare base.json head.json

Without --work, each run uses a new private temporary directory. Paths are written as <WORK> in the report,
but check input digests (`inputs_sha`) also hash file paths, so a byte-for-byte comparison needs both runs to
use the same --work path. WORK must not exist or must be empty: the script never deletes anything it did not
create, and afterwards it removes only what it created there.

It uses only interfaces present before and after the MalaClaw seam cut, and makes no model or network calls.
"""

from __future__ import annotations

import dataclasses
import json
import shutil
import sys
import tempfile
from pathlib import Path

FIXTURES = Path(__file__).resolve().parent.parent / "tests" / "fixtures"


class _State:
    """Anything with root, tools_path and exports: MalaClaw's Home before the cut, StatePaths after."""

    def __init__(self, root: Path):
        self.root = root
        self.tools_path = root / "tools.json"
        self.exports = root / "exports"


def _pdf(path: Path, pages: list[str]) -> Path:
    import matplotlib

    matplotlib.use("Agg")
    matplotlib.rcParams["pdf.fonttype"] = 42
    matplotlib.rcParams["svg.hashsalt"] = "seam"
    import matplotlib.pyplot as plt
    from matplotlib.backends.backend_pdf import PdfPages

    with PdfPages(path, metadata={"CreationDate": None, "ModDate": None}) as pdf:
        for text in pages:
            fig = plt.figure(figsize=(6, 4))
            fig.text(0.1, 0.5, text)
            pdf.savefig(fig)
            plt.close(fig)
    return path


MANUSCRIPTS = {
    "good": "# Survey {#sec:a}\n\nSparse attention reduces quadratic cost [@src02, ll. 3]. "
            "Retrieval adds 4 ms latency per query [@src01, ll. 2].\n",
    "locators": "# A\n\nOut of range [@src02, ll. 99]. Ghost [@ghost, ll. 1]. No locator [@src02]. "
                "Page on text [@src01, p. 1]. Reversed [@src02, ll. 4-3]. PDF page [@src03, p. 2]. "
                "PDF out of range [@src03, p. 9]. Odd [@src02, ch. 2].\n",
    "placeholders": "# A\n\nThis is TBD [@src02, ll. 3]. The code has a TODO marker [@src02, ll. 3]. "
                    "Lorem ipsum [@src02, ll. 4].\n\n# Empty\n\n# B {#sec:b}\n\n"
                    "See [Section 2](#sec-b) and @sec:b [@src02, ll. 5].\n",
    "uncited": "# A\n\nNothing is cited here.\n",
    "continuation": "# A\n\nBlock-sparse patterns reached 92.5% accuracy [@src02, ll. 4; ll. 5].\n",
}

LEDGER_ROWS = [
    {"finding_id": "c1", "obligation": "classify:s:1", "classification": "attributed_finding", "central": True},
    {"finding_id": "s1", "obligation": "support:s:1", "verdict": "supported", "severity": "none",
     "explanation": "x", "evidence": [{"source_key": "src02", "locator": "ll. 3"}]},
    {"finding_id": "k1", "obligation": "cite:1", "verdict": "supported", "severity": "none",
     "explanation": "x", "evidence": [{"source_key": "src02", "locator": "ll. 3"}]},
    {"finding_id": "c2", "obligation": "classify:s:2", "classification": "factual_claim"},
    {"finding_id": "s2", "obligation": "support:s:2", "verdict": "partly_supported", "severity": "major",
     "explanation": "x", "evidence": [{"source_key": "src01", "locator": "ll. 99"}]},
    {"finding_id": "k2", "obligation": "cite:2", "verdict": "insufficient_evidence", "severity": "minor",
     "explanation": "x", "evidence": [{"source_key": "src01", "locator": "ll. 2"}]},
    {"finding_id": "bad", "obligation": "support:s:9", "verdict": "supported"},
    {"finding_id": "c1", "obligation": "classify:s:2", "classification": "non_claim"},
    "not json",
]


def _validation(v) -> dict:
    return {"type": type(v).__name__, "ok": v.ok, "problems": list(v.problems), "partial": v.partial}


def _checks(res: dict) -> dict:
    return {name: {**dataclasses.asdict(r), "status": r.status()} for name, r in sorted(res.items())}


class WorkNotEmpty(Exception):
    pass


def run(work: Path | None = None) -> dict:
    """Run every case in `work` (absent or empty) or in a new private temporary directory. Afterwards remove
    only what this run created: the directory itself if it made it, otherwise just the entries it added."""
    if work is None:
        work, created = Path(tempfile.mkdtemp(prefix="seam-equivalence-")), True
    elif work.exists():
        if not work.is_dir() or any(work.iterdir()):
            raise WorkNotEmpty(f"{work} exists and is not an empty directory; refusing to use it")
        created = False
    else:
        work.mkdir(parents=True)
        created = True
    work = work.resolve()
    try:
        return _run(work)
    finally:
        if created:
            shutil.rmtree(work, ignore_errors=True)
        else:
            for p in work.iterdir():
                if p.is_dir() and not p.is_symlink():
                    shutil.rmtree(p, ignore_errors=True)
                else:
                    p.unlink()


def _run(work: Path) -> dict:
    from mrmaliang import checks, provenance, readiness, review, validate
    from mrmaliang.items import inventory
    from mrmaliang.sources import prepare_bundle

    state = _State(work / "state")
    state.root.mkdir()
    pandoc = shutil.which("pandoc")
    srcs = work / "sources"
    srcs.mkdir()
    for name in ("paper.md", "notes.txt"):
        shutil.copy(FIXTURES / name, srcs / name)
    _pdf(srcs / "z.pdf", ["Page one says 12 ms.", "Page two says 30 ms."])
    bundle = prepare_bundle([srcs / "paper.md", srcs / "notes.txt", srcs / "z.pdf"], work / "bundle")
    report: dict = {"pandoc": bool(pandoc), "bundle": {e.key: [e.kind, e.extraction, e.pages, e.lines, e.identity]
                                                       for e in bundle.entries}}
    # Output-contract validators on complete, incomplete and empty outputs.
    contract = {}
    for label, files in {"complete": {"manuscript.md": MANUSCRIPTS["good"], "completion.json":
                                      json.dumps({"title": "T", "sections": ["A"]}), "changes.md": "c",
                                      "review.md": "r", "review/ledger.jsonl": "{}\n", "review/report.md": "r"},
                         "broken": {"manuscript.md": "  \n", "completion.json": "{not json",
                                    "review/ledger.jsonl": "x\n"},
                         "empty": {}}.items():
        out = work / "contract" / label
        out.mkdir(parents=True)
        for rel, text in files.items():
            (out / rel).parent.mkdir(parents=True, exist_ok=True)
            (out / rel).write_text(text)
        contract[label] = {name: _validation(getattr(validate, name)(out)) for name in
                           ("draft_validator", "revise_validator", "review_validator", "research_review_validator")}
    report["contract"] = contract
    cases = {}
    for label, md in MANUSCRIPTS.items():
        out = work / "out" / label
        out.mkdir(parents=True)
        (out / "manuscript.md").write_text(md)
        items = inventory(md, out)
        case: dict = {"manuscript": validate.manuscript_problems(out, bundle),
                      "locators": {c.id: validate.locator_problem(bundle, c.key, c.locator) for c in items.citations}}
        res = checks.run_checks(out, bundle, pandoc, dest=work / "checks" / label)
        case["checks"] = _checks(res)
        base = review.base_obligations(items, out)
        ledger_path = work / "ledgers" / f"{label}.jsonl"
        ledger_path.parent.mkdir(parents=True, exist_ok=True)
        ledger_path.write_text("".join((r if isinstance(r, str) else json.dumps(r)) + "\n" for r in LEDGER_ROWS))
        led = review.parse_ledger(ledger_path, "att1", "ctx", set(base), items, bundle)
        case["claims"] = {"base_obligations": base, "ledger": review.ledger_to_json(led),
                          "coverage": review.coverage(review.derived_obligations(base, led), led)}
        obligations = review.derived_obligations(base, led)
        central = review.centrality(items, {}, led)
        problems = case["manuscript"]
        case["readiness"] = {
            "unreviewed": readiness.compute(problems, bundle, items, res, None, None, set(), None, state),
            "reviewed": readiness.compute(problems, bundle, items, res, obligations, led, central,
                                          {"ok": True}, state),
            "stale": readiness.compute(problems, bundle, items, res, obligations, led, central, None, state,
                                       stale=True),
        }
        cases[label] = case
    report["cases"] = cases
    # Attestation and resolution state feed effective identity, hence citation_identity readiness.
    provenance.attest(state, "source", "src02", "tester", bundle.entry("src02").sha256)
    (state.root / "resolutions.json").write_text(json.dumps({bundle.entry("src01").sha256: "resolved"}))
    label = "good"
    out = work / "out" / label
    items = inventory(MANUSCRIPTS[label], out)
    res = checks.run_checks(out, bundle, pandoc, dest=work / "checks" / "attested",
                            attestations=provenance.attestations(state))
    report["attested"] = {
        "identity": {e.key: provenance.effective_identity(e, state) for e in bundle.entries},
        "readiness": readiness.compute([], bundle, items, res, None, None, set(), None, state),
    }
    return json.loads(json.dumps(report, default=str).replace(str(work), "<WORK>"))


def main(argv: list[str]) -> int:
    if argv[:1] == ["run"] and len(argv) in (2, 4) and (len(argv) == 2 or argv[2] == "--work"):
        import mrmaliang

        out = Path(argv[1])
        if out.is_dir():
            print(f"{out} is a directory; give the path of the JSON report to write")
            return 2
        try:
            result = run(Path(argv[3]) if len(argv) == 4 else None)
        except WorkNotEmpty as exc:
            print(exc)
            return 2
        out.write_text(json.dumps(result, indent=1, sort_keys=True) + "\n")
        print(f"wrote {out} using mrmaliang from {Path(mrmaliang.__file__).parent}")
        return 0
    if len(argv) == 3 and argv[0] == "compare":
        a, b = (json.loads(Path(p).read_text()) for p in argv[1:])
        # The result type moved from malaclaw.jobs.Validation to mrmaliang.results.Validation; both are
        # named Validation and carry the same fields, so the type name is compared too.
        if a == b:
            print(f"identical: {len(a['cases'])} manuscript cases, {len(a['contract'])} contract cases")
            return 0
        print("DIFFERENT")
        for key in sorted(set(a) | set(b)):
            if a.get(key) != b.get(key):
                print(f"- {key} differs")
        return 1
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
