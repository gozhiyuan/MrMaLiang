"""The standalone producer verbs `prepare-sources` and `render`: offline, model-free, with frozen tool stubs."""

import hashlib
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
from jsonschema import Draft202012Validator

from mrmaliang import gate_cli, render, tools
from mrmaliang.contract import manifest_path, report_schema_path
from mrmaliang.digests import directory_files, directory_sha256
from mrmaliang.sources import load_bundle, prepare_bundle

FIXTURES = Path(__file__).parent / "fixtures"
MANIFEST = json.loads(manifest_path().read_text())
ENTRIES = {entry["command"][1]: entry for entry in MANIFEST["validators"]}
SCHEMA = Draft202012Validator(json.loads(report_schema_path().read_text()))
EXIT = {status: int(code) for code, status in MANIFEST["exit_codes"].items()}
PANDOC_STUB = """#!/bin/sh
case "$1" in
  --version) printf 'pandoc 3.14\\nhttps://pandoc.org\\n' ;;
  *) out=; prev=; for a in "$@"; do [ "$prev" = -o ] && out=$a; prev=$a; done
     if [ -n "$out" ]; then printf 'rendered %s\\n' "$out" > "$out"; else
     printf '{"blocks":[],"meta":{},"pandoc-api-version":[1,23]}\\n'; fi ;;
esac
"""
TECTONIC_STUB = "#!/bin/sh\nprintf 'Tectonic 0.17.0\\n'\n"
FIGURE_SPEC = {"kind": "line", "caption": "Measurements", "x": {"column": "x", "label": "x", "units": "s"},
               "y": {"column": "y", "label": "y", "units": "m"}}


def _stub(path: Path, text: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    path.chmod(0o755)
    return path


@pytest.fixture
def bin_dir(tmp_path, monkeypatch):
    """PATH holds only the Pandoc stub: no PDF engine, no real tools."""
    path = tmp_path / "bin"
    _stub(path / "pandoc", PANDOC_STUB)
    monkeypatch.setenv("PATH", str(path))
    monkeypatch.delenv("MRMALIANG_HOME", raising=False)
    return path


def _sources(root: Path, files: dict[str, str] | None = None) -> Path:
    root.mkdir(parents=True)
    for name, text in (files or {"paper.md": (FIXTURES / "paper.md").read_text(),
                                 "notes.txt": (FIXTURES / "notes.txt").read_text()}).items():
        (root / name).parent.mkdir(parents=True, exist_ok=True)
        (root / name).write_text(text)
    return root


def _manuscript(root: Path, figure: bool = True) -> Path:
    root.mkdir(parents=True)
    (root / "assets").mkdir()
    md = "# Results\n\nLatency was low [@src01, ll. 3].\n"
    if figure:
        md += "\nSee @fig:data.\n\n{{figure:data}}\n"
        fig = root / "assets" / "figures" / "data"
        fig.mkdir(parents=True)
        (fig / "spec.json").write_text(json.dumps(FIGURE_SPEC))
        (fig / "data.csv").write_text("x,y\n1,2\n2,4\n")
    (root / "manuscript.md").write_text(md)
    return root


def _args(verb: str, **paths: Path) -> list[str]:
    return [str(paths[arg[1:-1]]) if arg.startswith("{") else arg for arg in ENTRIES[verb]["command"][1:]]


def _run(verb: str, status: str, **paths: Path) -> dict:
    code = gate_cli.main(_args(verb, **paths))
    report = json.loads(paths["report"].read_bytes())
    SCHEMA.validate(report)
    assert (code, report["status"]) == (EXIT[status], status), report["findings"]
    assert report["operation"] == f"mrmaliang.{verb}"
    assert {f["id"] for f in report["findings"]} == set(report["check_ids"])
    assert set(ENTRIES[verb]["required_tools"]) <= set(report["tools"])
    # Producer semantics: delivery always present; anything but a pass publishes nothing.
    assert report["delivery"] in {"complete", "partial"}
    if status != "pass":
        assert report["delivery"] == "partial" and report["outputs"] == []
        out = paths["out_dir"]
        assert not out.exists() or directory_files(out, exclude=paths["report"]) == {}
    else:
        files = directory_files(paths["out_dir"], exclude=paths["report"])
        assert {row["path"]: row["sha256"] for row in report["outputs"]} == files
        assert {"name": "out_dir", "path": ".", "sha256": directory_sha256(files)} in report["directory_digests"]
    assert not any(p.name.startswith(".mrmaliang-") for p in paths["out_dir"].parent.rglob("*")
                   if paths["out_dir"].exists())
    return report


def _prepare(tmp_path, status="pass", name="run", sources=None):
    paths = {"sources": sources or tmp_path / "sources", "out_dir": tmp_path / name / "bundle",
             "report": tmp_path / name / "report.json"}
    return _run("prepare-sources", status, **paths), paths


def _render(root, status="pass", name="run", **extra):
    paths = {"manuscript": root / "manuscript.md", "assets": root / "assets", "out_dir": root.parent / name / "out",
             "report": root.parent / name / "report.json", **extra}
    return _run("render", status, **paths), paths


# prepare-sources

def test_prepare_sources_passes_and_freezes_a_valid_bundle(tmp_path):
    _sources(tmp_path / "sources")
    report, paths = _prepare(tmp_path)
    assert report["delivery"] == "complete" and report["tools"] == {"pypdf": report["tools"]["pypdf"]}
    assert {row["path"] for row in report["outputs"]} >= {"inventory.json", "manifest.json", "catalogue.md"}
    bundle = load_bundle(paths["out_dir"])
    assert [e.original_path for e in bundle.entries] == ["notes.txt", "paper.md"]
    assert bundle.verify() == []
    # The produced bundle is what the bundle gate accepts.
    gate = tmp_path / "gate.json"
    assert gate_cli.main(["validate-bundle", "--bundle", str(paths["out_dir"]), "--report", str(gate)]) == 0
    # Inputs are never modified.
    assert sorted(p.name for p in paths["sources"].iterdir()) == ["notes.txt", "paper.md"]


def test_prepare_sources_reports_are_deterministic_and_location_independent(tmp_path):
    reports = []
    for root in (tmp_path / "one" / "x", tmp_path / "two" / "deeper" / "x"):
        _sources(root / "sources")
        for name in ("first", "second"):
            _prepare(root, name=name, sources=root / "sources")
            reports.append((root / name / "report.json").read_bytes())
    assert len(set(reports)) == 1


def test_prepare_sources_with_some_unusable_sources_is_partial(tmp_path):
    _sources(tmp_path / "sources", {"paper.md": (FIXTURES / "paper.md").read_text(), "empty.txt": ""})
    report, _ = _prepare(tmp_path)
    assert report["delivery"] == "partial"
    assert any(f["severity"] == "warning" and f["message"].startswith("empty.txt: extraction failed")
               for f in report["findings"])


def test_prepare_sources_without_usable_text_fails_and_publishes_nothing(tmp_path):
    _sources(tmp_path / "sources", {"empty.txt": "", "blank.md": "\n\n"})
    report, paths = _prepare(tmp_path, "fail")
    assert any(f["id"] == "sources.extraction" and f["severity"] == "error" for f in report["findings"])
    assert list(paths["out_dir"].iterdir()) == []


@pytest.mark.parametrize("problem", ["no-supported-files", "out-not-empty", "out-inside-input", "out-is-report"])
def test_prepare_sources_invalid_input(tmp_path, problem):
    sources = _sources(tmp_path / "sources", {"data.bin": "x"} if problem == "no-supported-files" else None)
    paths = {"sources": sources, "out_dir": tmp_path / "out", "report": tmp_path / "report.json"}
    if problem == "out-not-empty":
        (tmp_path / "out").mkdir()
        (tmp_path / "out" / "keep.txt").write_text("mine")
    elif problem == "out-inside-input":
        paths["out_dir"] = sources / "bundle"
    elif problem == "out-is-report":
        paths["out_dir"] = paths["report"]
    before = {p: p.read_bytes() for p in tmp_path.rglob("*") if p.is_file()}
    code = gate_cli.main(_args("prepare-sources", **paths))
    report = json.loads(paths["report"].read_bytes())
    SCHEMA.validate(report)
    assert code == 2 and report["status"] == "invalid" and report["outputs"] == []
    assert report["findings"][-1]["id"] == "input.invalid"
    assert {p: p.read_bytes() for p in before} == before
    assert not (sources / "bundle").exists()


def test_prepare_sources_blocked_without_pypdf_creates_nothing(tmp_path, monkeypatch):
    _sources(tmp_path / "sources")
    import_module = gate_cli.importlib.import_module
    monkeypatch.setattr(gate_cli.importlib, "import_module",
                        lambda name: (_ for _ in ()).throw(ModuleNotFoundError(name)) if name == "pypdf"
                        else import_module(name))
    report, paths = _prepare(tmp_path, "blocked")
    assert report["tools"]["pypdf"] is None and not paths["out_dir"].exists()


def test_prepare_sources_error_discards_partial_outputs(tmp_path, monkeypatch):
    _sources(tmp_path / "sources")
    original = gate_cli.VERBS["prepare-sources"]

    def crash(report, inputs, pandoc, out, engine):
        original(report, inputs, pandoc, out, engine)
        raise RuntimeError("injected failure")

    monkeypatch.setitem(gate_cli.VERBS, "prepare-sources", crash)
    report, paths = _prepare(tmp_path, "error")
    assert report["findings"][-1]["message"] == "RuntimeError: injected failure"
    assert list(paths["out_dir"].iterdir()) == []


def test_native_bundle_keeps_absolute_original_paths(tmp_path):
    source = _sources(tmp_path / "sources") / "paper.md"
    bundle = prepare_bundle([source], tmp_path / "bundle")
    assert bundle.entry("src01").original_path == str(source.resolve())


# render

def test_render_without_pdf_engine_is_a_partial_pass(tmp_path, bin_dir):
    root = _manuscript(tmp_path / "paper")
    report, paths = _render(root)
    assert report["delivery"] == "partial"
    assert report["tools"]["pandoc"] == "3.14" and report["tools"]["xelatex"] is report["tools"]["tectonic"] is None
    assert {row["path"] for row in report["outputs"]} == {
        "manuscript.md", "manuscript.html", "assets/figures/data/figure.png", "assets/figures/data/figure.svg"}
    pdf = [f for f in report["findings"] if f["id"] == "render.pdf"]
    assert pdf == [{"id": "render.pdf", "severity": "warning", "claim_ref": None, "source_ref": None,
                    "message": "No PDF engine found (probed xelatex, tectonic); wrote HTML only. "
                               "The PDF was not produced."}]
    body = (paths["out_dir"] / "manuscript.md").read_text()
    assert "assets/figures/data/figure.png" in body and "[unaudited data]" in body
    assert sorted(p.name for p in (root / "assets" / "figures" / "data").iterdir()) == ["data.csv", "spec.json"]


def test_render_reports_are_deterministic_and_location_independent(tmp_path, bin_dir):
    reports = []
    for root in (tmp_path / "one" / "paper", tmp_path / "two" / "deeper" / "paper"):
        _manuscript(root)
        for name in ("first", "second"):
            _render(root, name=name)
            reports.append((root.parent / name / "report.json").read_bytes())
    assert len(set(reports)) == 1


def _frozen(tmp_path, monkeypatch, pandoc: Path, engine: Path | None, **override) -> Path:
    state = tmp_path / "state"
    state.mkdir(exist_ok=True)
    record = {"pandoc": {"path": str(pandoc), "version": "3.14", "sha256": tools.sha_file(pandoc)},
              "pdf_engine": None if engine is None else {
                  "name": "tectonic", "path": str(engine), "sha256": tools.sha_file(engine), "version": "0.17.0"}}
    if record["pdf_engine"]:
        record["pdf_engine"].update(override)
    (state / "tools.json").write_text(json.dumps(record))
    monkeypatch.setenv("MRMALIANG_HOME", str(state))
    return state / "tools.json"


def test_render_with_a_frozen_pdf_engine_is_complete(tmp_path, bin_dir, monkeypatch):
    engine = _stub(tmp_path / "tex" / "tectonic", TECTONIC_STUB)
    _frozen(tmp_path, monkeypatch, bin_dir / "pandoc", engine)
    report, _ = _render(_manuscript(tmp_path / "paper", figure=False))
    assert report["delivery"] == "complete" and report["tools"]["tectonic"] == "0.17.0"
    assert {row["path"] for row in report["outputs"]} == {"manuscript.md", "manuscript.html", "manuscript.pdf"}


def test_render_finds_a_pdf_engine_on_path(tmp_path, bin_dir):
    _stub(bin_dir / "tectonic", TECTONIC_STUB)
    report, _ = _render(_manuscript(tmp_path / "paper", figure=False))
    assert report["delivery"] == "complete" and report["tools"]["tectonic"] == "0.17.0"


@pytest.mark.parametrize("problem", ["missing", "nonexecutable", "wrapper-target", "timeout", "hash", "version",
                                     "malformed-entry", "unreadable", "malformed"])
def test_render_reprobes_the_pdf_engine_and_blocks_naming_the_path(problem, tmp_path, bin_dir, monkeypatch):
    real = _stub(tmp_path / "tex" / "tectonic", TECTONIC_STUB)
    engine = real
    if problem == "wrapper-target":
        engine = _stub(tmp_path / "tex" / "wrapper", f'#!/bin/sh\nexec "{real}" "$@"\n')
    elif problem == "timeout":
        real.write_text("#!/bin/sh\nif [ ! -e \"$0.ready\" ]; then /bin/sleep 2; fi\nprintf 'Tectonic 0.17.0\\n'\n")
        Path(str(real) + ".ready").touch()
    record = _frozen(tmp_path, monkeypatch, bin_dir / "pandoc", engine)
    root = _manuscript(tmp_path / "paper", figure=False)
    _render(root, name="before")
    culprit = engine
    if problem in {"missing", "wrapper-target"}:
        real.unlink()
    elif problem == "nonexecutable":
        real.chmod(0o644)
    elif problem == "timeout":
        Path(str(real) + ".ready").unlink()
        monkeypatch.setattr(tools, "PROBE_TIMEOUT", 0.1)
    elif problem == "hash":
        real.write_text(TECTONIC_STUB + "# changed\n")
    elif problem == "version":
        # Same frozen hash as the new bytes, but the binary no longer reports the frozen version.
        real.write_text(TECTONIC_STUB.replace("0.17.0", "0.18.0"))
        _frozen(tmp_path, monkeypatch, bin_dir / "pandoc", real)
    else:
        culprit = record
        if problem == "malformed-entry":
            record.write_text(record.read_text().replace('"name": "tectonic"', '"name": "lualatex"'))
        elif problem == "unreadable":
            record.unlink()
            record.mkdir()
        else:
            record.write_text("{{")
    report, paths = _render(root, "blocked", name="after")
    assert any(f["severity"] == "error" and str(culprit) in f["message"] for f in report["findings"])
    assert not paths["out_dir"].exists()


def test_render_blocks_on_an_unusable_engine_on_path(tmp_path, bin_dir):
    (bin_dir / "xelatex").write_text("not executable")
    report, _ = _render(_manuscript(tmp_path / "paper", figure=False), "blocked")
    assert report["tools"]["xelatex"] is None
    assert any(f["id"] == "env.pdf_engine" and str(bin_dir / "xelatex") in f["message"] for f in report["findings"])


def test_render_blocked_without_pandoc_names_the_path(tmp_path, bin_dir, monkeypatch):
    record = _frozen(tmp_path, monkeypatch, bin_dir / "pandoc", None)
    (bin_dir / "pandoc").unlink()
    report, _ = _render(_manuscript(tmp_path / "paper", figure=False), "blocked")
    assert report["tools"]["pandoc"] is None and record.exists()
    assert any(f["id"] == "env.pandoc" and str(bin_dir / "pandoc") in f["message"] for f in report["findings"])


def test_render_pandoc_failure_mid_run_blocks_and_publishes_nothing(tmp_path, bin_dir):
    (bin_dir / "pandoc").write_text(PANDOC_STUB.replace("printf 'rendered %s\\n' \"$out\" > \"$out\"", "exit 9"))
    report, _ = _render(_manuscript(tmp_path / "paper"), "blocked")
    assert report["findings"][-1]["id"] == "render.html"
    assert str(bin_dir / "pandoc") in report["findings"][-1]["message"]


def test_render_fails_when_pandoc_writes_no_html(tmp_path, bin_dir):
    (bin_dir / "pandoc").write_text(PANDOC_STUB.replace("printf 'rendered %s\\n' \"$out\" > \"$out\"", ":"))
    report, _ = _render(_manuscript(tmp_path / "paper"), "fail")
    assert report["findings"][-1] == {"id": "render.html", "severity": "error", "claim_ref": None,
                                      "source_ref": None, "message": "Pandoc did not write manuscript.html"}


def test_render_invalid_manuscript(tmp_path, bin_dir):
    root = _manuscript(tmp_path / "paper")
    (root / "manuscript.md").write_bytes(b"\xff\xfe not utf-8")
    report, _ = _render(root, "invalid")
    assert report["findings"][-1]["id"] == "input.invalid"


def test_render_refuses_an_output_directory_inside_the_assets(tmp_path, bin_dir):
    root = _manuscript(tmp_path / "paper")
    report, _ = _render(root, "invalid", out_dir=root / "assets" / "out")
    assert "overlaps the assets input" in report["findings"][-1]["message"]


def test_render_error_writes_error_report(tmp_path, bin_dir, monkeypatch):
    monkeypatch.setitem(gate_cli.VERBS, "render", lambda *args: (_ for _ in ()).throw(RuntimeError("boom")))
    report, _ = _render(_manuscript(tmp_path / "paper"), "error")
    assert report["findings"][-1]["message"] == "RuntimeError: boom"


def test_render_with_an_unrenderable_figure_is_partial(tmp_path, bin_dir):
    root = _manuscript(tmp_path / "paper")
    (root / "assets" / "figures" / "data" / "spec.json").write_text(json.dumps({**FIGURE_SPEC, "x": {
        "column": "absent", "label": "x", "units": "s"}}))
    report, paths = _render(root)
    assert report["delivery"] == "partial"
    assert any(f["id"] == "render.content" and f["severity"] == "warning" and "asset fig:data unavailable"
               in f["message"] for f in report["findings"])
    assert not (paths["out_dir"] / "assets").exists()


def test_reproducible_figures_are_byte_identical(tmp_path):
    root = _manuscript(tmp_path / "paper")
    fig = root / "assets" / "figures" / "data"
    outputs = []
    for n in range(2):
        result = render.render_figure(fig, tmp_path / f"r{n}", reproducible=True)
        assert result["ok"], result
        outputs.append({name: (tmp_path / f"r{n}" / name).read_bytes() for name in ("figure.png", "figure.svg")})
    assert outputs[0] == outputs[1]


# producer vs gate

def test_producers_carry_no_gate_semantics(tmp_path, bin_dir):
    for verb in ("prepare-sources", "render"):
        assert ENTRIES[verb]["gate"] is False and ENTRIES[verb]["implemented"] is True
    _sources(tmp_path / "sources")
    report, paths = _prepare(tmp_path)
    assert "delivery" in report
    # A producer report never stands in for a gate report.
    project = tmp_path / "project"
    shutil.copytree(paths["out_dir"], project / "bundle")
    (project / "manuscript.md").write_text("# Survey\n")
    (project / "claims.jsonl").write_text("")
    (project / "assets").mkdir()
    (project / "reports").mkdir()
    shutil.copy(paths["report"], project / "reports" / "validate-bundle.json")
    target = tmp_path / "readiness.json"
    assert gate_cli.main(["validate-readiness", "--project", str(project), "--report", str(target)]) == 2
    assert "Invalid gate report reports/validate-bundle.json" in json.loads(target.read_bytes())["findings"][-1][
        "message"]


def test_render_with_real_pandoc(tmp_path, monkeypatch, pandoc):
    """Real Pandoc (skipped without it; CI has it): HTML is written and repeat renders are byte-identical."""
    bin_dir = tmp_path / "real-bin"
    bin_dir.mkdir()
    os.symlink(pandoc, bin_dir / "pandoc")
    monkeypatch.setenv("PATH", str(bin_dir))
    monkeypatch.delenv("MRMALIANG_HOME", raising=False)
    root = _manuscript(tmp_path / "paper")
    reports = []
    for name in ("first", "second"):
        report, paths = _render(root, name=name)
        assert report["delivery"] == "partial"
        html = (paths["out_dir"] / "manuscript.html").read_text()
        assert 'src="assets/figures/data/figure.png"' in html and "Measurements" in html
        reports.append(paths["report"].read_bytes())
    assert reports[0] == reports[1]


def test_cli_entry_point_runs_both_producers(tmp_path, bin_dir):
    _sources(tmp_path / "sources")
    root = _manuscript(tmp_path / "paper")
    for verb, paths in (("prepare-sources", {"sources": tmp_path / "sources"}),
                        ("render", {"manuscript": root / "manuscript.md", "assets": root / "assets"})):
        paths.update(out_dir=tmp_path / verb / "out", report=tmp_path / verb / "report.json")
        result = subprocess.run([sys.executable, "-m", "mrmaliang.gate_cli", *_args(verb, **paths)],
                                capture_output=True, text=True, timeout=120)
        assert result.returncode == 0, result.stderr
        report = json.loads(paths["report"].read_bytes())
        SCHEMA.validate(report)
        digest = hashlib.sha256((paths["out_dir"] / report["outputs"][0]["path"]).read_bytes()).hexdigest()
        assert digest == report["outputs"][0]["sha256"]


def test_render_drops_a_figure_whose_renderer_fails(tmp_path, bin_dir, monkeypatch):
    def failed(fig_dir, out_dir, *, reproducible):
        assert reproducible
        out_dir.mkdir(parents=True)
        (out_dir / "figure.svg").write_text("<svg/>")  # a half-written render must not be referenced
        return {"ok": False, "problems": ["render failed: injected"], "png": None, "svg": None, "render": {}}

    monkeypatch.setattr(render, "render_figure", failed)
    report, paths = _render(_manuscript(tmp_path / "paper"))
    assert report["delivery"] == "partial"
    assert {"id": "render.figures", "severity": "warning", "claim_ref": None, "source_ref": None,
            "message": "fig:data: render failed: injected"} in report["findings"]
    assert "figure.svg" not in (paths["out_dir"] / "manuscript.md").read_text()
