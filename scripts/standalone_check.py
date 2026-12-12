"""Prove that MrMaLiang's deterministic modules import and run without MalaClaw.

Run it in an environment where MalaClaw is not installed (CI's `standalone` job), or anywhere with `--block`,
which makes any `malaclaw` import fail as if the package were absent. It imports every deterministic module,
runs a small offline validation flow on the test fixtures, checks that the native modules and the `maliang`
entry point fail clearly, and finally asserts that nothing loaded MalaClaw.
"""

from __future__ import annotations

import importlib
import importlib.abc
import io
import json
import subprocess
import sys
import tempfile
from contextlib import redirect_stderr
from pathlib import Path

DETERMINISTIC = ["sources", "items", "brief", "assets", "render", "xref", "sanitize", "safe_eval", "bounded",
                 "locators", "results", "paths", "validate", "provenance", "tools", "checks", "review",
                 "calibrate", "readiness", "export", "contract", "launcher", "digests", "gate_report", "gates",
                 "producers", "gate_cli"]
# Native job path: these keep their MalaClaw imports and need `mrmaliang[native]`.
NATIVE = ["app", "research", "reviews", "cli", "assessment", "package"]
FIXTURES = Path(__file__).resolve().parent.parent / "tests" / "fixtures"


class _Block(importlib.abc.MetaPathFinder):
    def find_spec(self, name, path=None, target=None):
        if name == "malaclaw" or name.startswith("malaclaw."):
            raise ModuleNotFoundError(f"No module named {name!r}", name=name)
        return None


def _flow(work: Path) -> None:
    from mrmaliang import checks, provenance, readiness, review, validate
    from mrmaliang.items import inventory
    from mrmaliang.paths import LocalPaths
    from mrmaliang.results import Validation
    from mrmaliang.sources import prepare_bundle

    state = LocalPaths(work / "state")
    state.root.mkdir(parents=True)
    bundle = prepare_bundle([FIXTURES / "notes.txt", FIXTURES / "paper.md"], work / "bundle")
    out = work / "out"
    out.mkdir()
    md = "# Survey\n\nSparse attention reduces quadratic cost [@src02, ll. 3].\n"
    (out / "manuscript.md").write_text(md)
    (out / "completion.json").write_text(json.dumps({"title": "Survey", "sections": ["Survey"]}))
    v = validate.draft_validator(out)
    assert isinstance(v, Validation) and v.ok, v
    problems = validate.manuscript_problems(out, bundle)
    assert problems == [], problems
    items = inventory(md, out)
    res = checks.run_checks(out, bundle, None, dest=work / "checks")  # no Pandoc: content check is blocked
    assert res["citations"].status() == "pass", res["citations"]
    assert res["content"].status() == "blocked", res["content"]
    provenance.attest(state, "source", "src02", "standalone-check", bundle.entry("src02").sha256)
    assert provenance.effective_identity(bundle.entry("src02"), state) == "attested"
    base = review.base_obligations(items, out)
    rd = readiness.compute(problems, bundle, items, res, base, None, set(), None, state)
    assert rd["manuscript_complete"]["pass"] is True and rd["citation_identity"]["pass"] is True, rd
    assert rd["asset_checks"]["status"] == "blocked" and rd["research_ready"] is False, rd


def _cli_flow(binary: Path, work: Path) -> None:
    from jsonschema import Draft202012Validator

    from mrmaliang.contract import manifest_path, report_schema_path
    from mrmaliang.paths import LocalPaths
    from mrmaliang.provenance import attest
    from mrmaliang.sources import prepare_bundle

    project = work / "project"
    bundle = prepare_bundle([FIXTURES / "paper.md"], project / "bundle")
    attest(LocalPaths(project), "source", "src01", "standalone-check", bundle.entry("src01").sha256)
    (project / "manuscript.md").write_text("# Survey\n\nSparse attention reduces cost [@src01, ll. 3].\n")
    evidence = {"source_key": "src01", "locator": "ll. 3"}
    rows = [{"finding_id": "classification", "obligation": "classify:s:1", "classification": "factual_claim"}]
    rows.extend({"finding_id": obligation, "obligation": obligation, "verdict": "supported",
                 "explanation": "Verified on the source line", "evidence": [evidence]}
                for obligation in ("support:s:1", "cite:1"))
    (project / "claims.jsonl").write_text("".join(json.dumps(row) + "\n" for row in rows))
    (project / "assets").mkdir()
    sources = work / "sources"
    sources.mkdir()
    (sources / "paper.md").write_bytes((FIXTURES / "paper.md").read_bytes())
    paths = {"project": project, "bundle": project / "bundle", "manuscript": project / "manuscript.md",
             "claims": project / "claims.jsonl", "assets": project / "assets", "sources": sources}
    manifest = json.loads(manifest_path().read_text())
    schema = Draft202012Validator(json.loads(report_schema_path().read_text()))
    passed = []
    for entry in manifest["validators"]:
        if not entry["implemented"]:
            continue
        verb = entry["command"][1]
        paths["report"] = project / "reports" / f"{verb}.json"
        paths["out_dir"] = work / "out" / verb  # producers only; outside every input
        args = [str(paths[arg[1:-1]]) if arg.startswith("{") else arg for arg in entry["command"][1:]]
        result = subprocess.run([str(binary), *args], capture_output=True, text=True, timeout=60)
        assert result.returncode == 0, (args, result.stderr, paths["report"].read_text() if paths["report"].exists() else "")
        report = json.loads(paths["report"].read_text())
        schema.validate(report)
        assert report["status"] == "pass" and report["operation"] == entry["name"], report
        delivery = ""
        if "{out_dir}" in entry["command"]:
            assert report["outputs"] and report["delivery"] in {"complete", "partial"}, report
            delivery = f" (delivery {report['delivery']}, {len(report['outputs'])} outputs)"
        print(f"ok   mrmaliang {verb}{delivery}")
        passed.append(verb)
    assert len(passed) == 8, passed
    print(f"ok   {len(passed)} installed standalone CLI verbs")


def main(argv: list[str]) -> int:
    if "--block" in argv:
        sys.meta_path.insert(0, _Block())
    try:
        import malaclaw  # noqa: F401
    except ModuleNotFoundError:
        pass
    else:
        print("MalaClaw is importable here; run without it installed or pass --block")
        return 2
    for name in DETERMINISTIC:
        importlib.import_module(f"mrmaliang.{name}")
        print(f"ok   mrmaliang.{name}")
    with tempfile.TemporaryDirectory() as tmp:
        _flow(Path(tmp))
        if "--cli" in argv:
            _cli_flow(Path(argv[argv.index("--cli") + 1]).resolve(), Path(tmp))
    print("ok   offline flow: bundle, draft validator, manuscript problems, checks, attestation, readiness")
    for name in NATIVE:
        try:
            importlib.import_module(f"mrmaliang.{name}")
        except ModuleNotFoundError as exc:
            assert exc.name.split(".")[0] == "malaclaw", exc
            print(f"ok   mrmaliang.{name} needs mrmaliang[native]")
        else:
            raise AssertionError(f"mrmaliang.{name} imported without MalaClaw; move it to DETERMINISTIC")
    from mrmaliang import launcher

    err = io.StringIO()
    with redirect_stderr(err):
        code = launcher.main(["status"])
    assert code == 3 and "mrmaliang[native]" in err.getvalue(), (code, err.getvalue())
    print("ok   maliang exits 3 and names mrmaliang[native]")
    loaded = sorted(m for m in sys.modules if m == "malaclaw" or m.startswith("malaclaw."))
    assert not loaded, loaded
    print("ok   malaclaw never loaded")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
