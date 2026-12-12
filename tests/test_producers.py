"""The standalone producer verbs `prepare-sources` and `render`: offline, model-free, with frozen tool stubs."""

import errno
import hashlib
import json
import os
import shutil
import signal
import subprocess
import sys
import time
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
    # A warm Tectonic bundle cache: standalone render reads it offline and never downloads.
    (tmp_path / "tectonic-cache").mkdir()
    monkeypatch.setenv("TECTONIC_CACHE_DIR", str(tmp_path / "tectonic-cache"))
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
    # No staging root, cache or temp file outlives the run.
    assert not any(".mrmaliang-" in p.name for p in paths["out_dir"].parent.rglob("*"))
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
    assert not paths["out_dir"].exists()


@pytest.mark.parametrize("problem", ["no-supported-files", "out-not-empty", "out-holds-an-empty-dir",
                                     "out-inside-input", "out-is-a-file"])
def test_prepare_sources_invalid_input(tmp_path, problem):
    sources = _sources(tmp_path / "sources", {"data.bin": "x"} if problem == "no-supported-files" else None)
    paths = {"sources": sources, "out_dir": tmp_path / "out", "report": tmp_path / "report.json"}
    if problem == "out-not-empty":
        (tmp_path / "out").mkdir()
        (tmp_path / "out" / "keep.txt").write_text("mine")
    elif problem == "out-inside-input":
        paths["out_dir"] = sources / "bundle"
    elif problem == "out-holds-an-empty-dir":
        (tmp_path / "out" / "empty").mkdir(parents=True)
    elif problem == "out-is-a-file":
        (tmp_path / "out").write_text("mine")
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
    assert not paths["out_dir"].exists()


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
    assert any(f["id"] == "render.assets" and f["severity"] == "warning" and "asset fig:data unavailable"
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


# Publish rule: out_dir is absent or empty, the report lives outside it, and one rename(2) publishes.

def _validate_bundle(bundle: Path, report: Path) -> int:
    return gate_cli.main(["validate-bundle", "--bundle", str(bundle), "--report", str(report)])


@pytest.mark.parametrize("rel", ["report.json", "manifest.json", "text/report.json"])
def test_report_inside_out_dir_writes_nothing(tmp_path, capsys, rel):
    _sources(tmp_path / "sources")
    out = tmp_path / "bundle"
    paths = {"sources": tmp_path / "sources", "out_dir": out, "report": out / rel}
    assert gate_cli.main(_args("prepare-sources", **paths)) == 2
    assert "is inside the output directory" in capsys.readouterr().err
    assert not out.exists() and sorted(p.name for p in tmp_path.iterdir()) == ["sources"]


def test_rerun_with_report_inside_an_existing_bundle_never_touches_it(tmp_path, capsys):
    """Re-check finding 2: a rejected rerun must not overwrite the frozen bundle's manifest."""
    _sources(tmp_path / "sources")
    _, paths = _prepare(tmp_path)
    before = {p: p.read_bytes() for p in paths["out_dir"].rglob("*") if p.is_file()}
    rerun = {**paths, "report": paths["out_dir"] / "manifest.json"}
    assert gate_cli.main(_args("prepare-sources", **rerun)) == 2
    assert "is inside the output directory" in capsys.readouterr().err
    assert {p: p.read_bytes() for p in paths["out_dir"].rglob("*") if p.is_file()} == before
    assert _validate_bundle(paths["out_dir"], tmp_path / "validate.json") == 0


def test_nested_previous_report_is_refused_and_untouched(tmp_path, capsys):
    """Re-check finding 3: no producer report is ever added to a frozen bundle."""
    _sources(tmp_path / "sources")
    out = tmp_path / "bundle"
    previous = out / "text" / "report.json"
    previous.parent.mkdir(parents=True)
    previous.write_text("{}")
    paths = {"sources": tmp_path / "sources", "out_dir": out, "report": previous}
    assert gate_cli.main(_args("prepare-sources", **paths)) == 2
    assert previous.read_text() == "{}" and [p for p in out.rglob("*") if p.is_file()] == [previous]


def _alias(root: Path, real: str, alias: str) -> None:
    """Make `alias` name the same directory as `real`. On a case-insensitive filesystem (APFS, the default
    on macOS) a case variant already does, with no link at all; elsewhere a symlink stands in, so these
    tests run (CI treats a skip as a failure). The identity check itself is pinned on any filesystem by the
    hardlink tests and test_report_identity_check_ignores_spelling."""
    if not (root / alias).exists():
        (root / alias).symlink_to(real, target_is_directory=True)
    assert os.path.samefile(root / alias, root / real)


def test_case_alias_report_cannot_overwrite_a_published_manifest(tmp_path, capsys, monkeypatch):
    """Review 3, repro (a): a retry with --report NONEMPTY/manifest.json must not touch nonempty/."""
    monkeypatch.chdir(tmp_path)
    _sources(tmp_path / "sources")
    paths = {"sources": tmp_path / "sources", "out_dir": tmp_path / "nonempty", "report": tmp_path / "first.json"}
    _run("prepare-sources", "pass", **paths)
    before = {p: p.read_bytes() for p in paths["out_dir"].rglob("*") if p.is_file()}
    _alias(tmp_path, "nonempty", "NONEMPTY")
    retry = {**paths, "report": Path("NONEMPTY/manifest.json")}
    assert gate_cli.main(_args("prepare-sources", **retry)) == 2
    assert "is inside the output directory" in capsys.readouterr().err
    assert {p: p.read_bytes() for p in paths["out_dir"].rglob("*") if p.is_file()} == before
    assert _validate_bundle(paths["out_dir"], tmp_path / "validate.json") == 0


def test_case_alias_of_an_absent_out_dir_is_refused(tmp_path, capsys, monkeypatch):
    """Review 3, repro (b): --out NewBundle (absent) with --report newbundle/report.json writes nothing."""
    monkeypatch.chdir(tmp_path)
    _sources(tmp_path / "sources")
    if not _case_insensitive(tmp_path):
        # A dangling symlink is the case-sensitive stand-in for a name that will alias the new out_dir.
        (tmp_path / "newbundle").symlink_to("NewBundle", target_is_directory=True)
    paths = {"sources": Path("sources"), "out_dir": Path("NewBundle"), "report": Path("newbundle/report.json")}
    assert gate_cli.main(_args("prepare-sources", **paths)) == 2
    assert "is inside the output directory" in capsys.readouterr().err
    assert not (tmp_path / "NewBundle").exists()
    assert sorted(p.name for p in tmp_path.iterdir() if not p.is_symlink()) == ["sources"]


def test_case_alias_report_cannot_overwrite_an_input(tmp_path, capsys, monkeypatch):
    """Review 3, repro (c): --sources AliasSources with --report aliassources/paper.txt writes nothing."""
    monkeypatch.chdir(tmp_path)
    _sources(tmp_path / "AliasSources", {"paper.txt": "Latency was 4 ms.\n"})
    _alias(tmp_path, "AliasSources", "aliassources")
    paths = {"sources": Path("AliasSources"), "out_dir": Path("out"), "report": Path("aliassources/paper.txt")}
    assert gate_cli.main(_args("prepare-sources", **paths)) == 2
    assert "overlaps a supplied input" in capsys.readouterr().err
    assert (tmp_path / "AliasSources" / "paper.txt").read_text() == "Latency was 4 ms.\n"
    assert not (tmp_path / "out").exists()


def test_unopenable_report_parent_writes_nothing(tmp_path, capsys):
    """Close review, finding 1: a report parent that cannot be opened as a directory fd (mode 0300 gives
    EACCES) makes the report path unusable. No path-based fallback: exit 2, nothing written, stderr only."""
    _sources(tmp_path / "sources")
    parent = tmp_path / "reports"
    parent.mkdir(mode=0o300)
    parent.chmod(0o300)
    paths = {"sources": tmp_path / "sources", "out_dir": tmp_path / "bundle", "report": parent / "report.json"}
    try:
        code = gate_cli.main(_args("prepare-sources", **paths))
    finally:
        parent.chmod(0o700)
    assert code == 2
    assert "Cannot open the report directory" in capsys.readouterr().err
    assert list(parent.iterdir()) == [] and not (tmp_path / "bundle").exists()


def test_early_rejection_report_goes_through_the_opened_parent(tmp_path, monkeypatch):
    """Close review, finding 1: a nonempty out_dir is rejected after the report parent is opened, so swapping
    that parent for a symlink into the existing bundle cannot turn the invalid report into its manifest."""
    _sources(tmp_path / "sources")
    _, paths = _prepare(tmp_path)
    out, parent = paths["out_dir"], tmp_path / "reports"
    parent.mkdir()
    before = {p: p.read_bytes() for p in out.rglob("*") if p.is_file()}
    serialize = gate_cli.Report.serialize

    def swap_then_serialize(self, *args, **kwargs):
        if not parent.is_symlink():
            parent.rename(tmp_path / "reports-moved")
            parent.symlink_to(out, target_is_directory=True)
        return serialize(self, *args, **kwargs)

    monkeypatch.setattr(gate_cli.Report, "serialize", swap_then_serialize)
    assert gate_cli.main(_args("prepare-sources", **{**paths, "report": parent / "manifest.json"})) == 2
    monkeypatch.undo()
    assert {p: p.read_bytes() for p in out.rglob("*") if p.is_file()} == before
    report = json.loads((tmp_path / "reports-moved" / "manifest.json").read_text())
    assert report["status"] == "invalid" and "is not empty" in report["findings"][-1]["message"]
    assert _validate_bundle(out, tmp_path / "validate.json") == 0


def _planned_alias(tmp_path: Path) -> None:
    """`plannedbundle` aliases the planned (absent) out_dir `PlannedBundle`: by case on a case-insensitive
    filesystem, else through a dangling symlink."""
    if not _case_insensitive(tmp_path):
        (tmp_path / "plannedbundle").symlink_to("PlannedBundle", target_is_directory=True)


def test_malformed_arguments_never_write_into_the_planned_out_dir(tmp_path, capsys, monkeypatch):
    """Close review, finding 2: an unknown flag still runs the identity check against the planned out_dir
    before writing an error report; an aliased report path gets nothing written and stderr only."""
    monkeypatch.chdir(tmp_path)
    _sources(tmp_path / "sources")
    _planned_alias(tmp_path)
    argv = ["prepare-sources", "--sources", "sources", "--out", "PlannedBundle",
            "--report", "plannedbundle/error.json", "--bogus"]
    assert gate_cli.main(argv) == 2
    assert capsys.readouterr().err
    assert not (tmp_path / "PlannedBundle").exists()
    assert sorted(p.name for p in tmp_path.iterdir() if not p.is_symlink()) == ["sources"]


def test_startup_failure_never_writes_into_the_planned_out_dir(tmp_path, capsys, monkeypatch):
    """Close review, finding 2: with the command manifest missing, the startup error report gets the same
    identity check; an aliased report path gets nothing written and stderr only."""
    monkeypatch.chdir(tmp_path)
    _sources(tmp_path / "sources")
    _planned_alias(tmp_path)
    monkeypatch.setattr(gate_cli, "manifest_path", lambda: tmp_path / "missing" / "validators.json")
    argv = ["prepare-sources", "--sources", "sources", "--out", "PlannedBundle",
            "--report", "plannedbundle/error.json"]
    assert gate_cli.main(argv) == 4
    assert "CLI startup failed" in capsys.readouterr().err
    assert not (tmp_path / "PlannedBundle").exists()
    assert sorted(p.name for p in tmp_path.iterdir() if not p.is_symlink()) == ["sources"]


def test_error_reports_still_land_at_a_safe_external_path(tmp_path, monkeypatch):
    """The checks above refuse only aliased paths: an external error report is still written."""
    monkeypatch.chdir(tmp_path)
    _sources(tmp_path / "sources")
    argv = ["prepare-sources", "--sources", "sources", "--out", "PlannedBundle", "--report", "error.json"]
    assert gate_cli.main([*argv, "--bogus"]) == 2
    assert json.loads((tmp_path / "error.json").read_text())["status"] == "invalid"
    monkeypatch.setattr(gate_cli, "manifest_path", lambda: tmp_path / "missing" / "validators.json")
    assert gate_cli.main(argv) == 4
    assert json.loads((tmp_path / "error.json").read_text())["status"] == "error"
    assert not (tmp_path / "PlannedBundle").exists()


def _case_insensitive(root: Path) -> bool:
    probe = root / "case-probe"
    probe.mkdir()
    try:
        return (root / "CASE-PROBE").exists()
    finally:
        probe.rmdir()


def test_hardlinked_report_target_of_an_input_is_refused(tmp_path, capsys):
    """Forced alias that no spelling check sees, on any filesystem: the report path is a hardlink of an input."""
    _sources(tmp_path / "sources")
    (tmp_path / "elsewhere").mkdir()
    link = tmp_path / "elsewhere" / "paper.md"
    os.link(tmp_path / "sources" / "paper.md", link)
    original = link.read_bytes()
    paths = {"sources": tmp_path / "sources", "out_dir": tmp_path / "bundle", "report": link}
    assert gate_cli.main(_args("prepare-sources", **paths)) == 2
    assert "same file as part of the sources input" in capsys.readouterr().err
    assert link.read_bytes() == original and os.path.samefile(link, tmp_path / "sources" / "paper.md")
    assert not (tmp_path / "bundle").exists()


def test_hardlinked_report_target_of_an_output_is_refused(tmp_path, capsys):
    """The report path is a hardlink of a file in out_dir: refused as inside it, and nothing is written."""
    _sources(tmp_path / "sources")
    _, paths = _prepare(tmp_path)
    link = tmp_path / "manifest-link.json"
    os.link(paths["out_dir"] / "manifest.json", link)
    original = link.read_bytes()
    assert gate_cli.main(_args("prepare-sources", **{**paths, "report": link})) == 2
    assert "same file as one in the output directory" in capsys.readouterr().err
    assert link.read_bytes() == original and os.path.samefile(link, paths["out_dir"] / "manifest.json")


def test_report_identity_check_ignores_spelling(tmp_path):
    """The containment check compares (st_dev, st_ino), never path text: an unresolved alias is caught."""
    out = tmp_path / "out"
    out.mkdir()
    (tmp_path / "alias").symlink_to(out, target_is_directory=True)
    with pytest.raises(gate_cli.ReportInsideOutput):
        gate_cli._check_report_output(tmp_path / "alias" / "sub" / "report.json", out)
    sources = tmp_path / "sources"
    sources.mkdir()
    (tmp_path / "src-alias").symlink_to(sources, target_is_directory=True)
    entries = [{"name": "sources", "kind": "directory"}]
    with pytest.raises(gate_cli.ReportRefused):
        gate_cli._check_report_inputs(tmp_path / "src-alias" / "r.json", entries, {"sources": sources})
    gate_cli._check_report_output(tmp_path / "report.json", out)  # a sibling is fine
    gate_cli._check_report_inputs(tmp_path / "report.json", entries, {"sources": sources})


def test_swapping_the_report_parent_after_validation_cannot_redirect_the_report(tmp_path, monkeypatch):
    """Review 3, finding 4: the report is written through the parent opened during validation. Replacing
    that parent with a symlink into the new bundle afterwards must not overwrite the bundle's manifest."""
    _sources(tmp_path / "sources")
    out, parent = tmp_path / "bundle", tmp_path / "reports"
    parent.mkdir()
    publish = gate_cli._publish

    def publish_then_swap(staging, target_out):
        publish(staging, target_out)
        parent.rename(tmp_path / "reports-moved")
        parent.symlink_to(out, target_is_directory=True)

    monkeypatch.setattr(gate_cli, "_publish", publish_then_swap)
    paths = {"sources": tmp_path / "sources", "out_dir": out, "report": parent / "manifest.json"}
    assert gate_cli.main(_args("prepare-sources", **paths)) == 0
    report = json.loads((tmp_path / "reports-moved" / "manifest.json").read_text())
    assert report["status"] == "pass" and report["outputs"]
    assert _validate_bundle(out, tmp_path / "validate.json") == 0


def test_published_bundle_verifies_and_is_private(tmp_path):
    """Re-check finding 6: out_dir keeps the private staging mode; the report is written 0600."""
    _sources(tmp_path / "sources")
    out = tmp_path / "bundle"
    out.mkdir(mode=0o755)
    out.chmod(0o755)
    paths = {"sources": tmp_path / "sources", "out_dir": out, "report": tmp_path / "report.json"}
    report = _run("prepare-sources", "pass", **paths)
    assert out.stat().st_mode & 0o777 == 0o700
    assert paths["report"].stat().st_mode & 0o777 == 0o600
    assert _validate_bundle(out, tmp_path / "validate.json") == 0
    assert load_bundle(out).verify() == []


def test_failed_publish_keeps_out_dir_and_replaces_the_report_atomically(tmp_path, monkeypatch):
    """Re-check finding 5: no backup and no rollback; a failed rename leaves out_dir exactly as it was."""
    _sources(tmp_path / "sources")
    out = tmp_path / "bundle"
    out.mkdir()
    target = tmp_path / "report.json"
    target.write_text("previous report\n")
    monkeypatch.setattr(gate_cli.os, "rename", lambda src, dst: (_ for _ in ()).throw(
        PermissionError(13, "Permission denied")))
    paths = {"sources": tmp_path / "sources", "out_dir": out, "report": target}
    report = _run("prepare-sources", "error", **paths)
    assert "Cannot publish into" in report["findings"][-1]["message"]
    assert list(out.iterdir()) == []


@pytest.mark.parametrize("code", [errno.EXDEV, errno.EBUSY])
def test_mount_point_output_is_invalid_and_named(tmp_path, monkeypatch, code):
    """Re-check finding 7: a mount-root out_dir cannot take a rename from its parent; say so, as invalid."""
    _sources(tmp_path / "sources")
    monkeypatch.setattr(gate_cli.os, "rename", lambda src, dst: (_ for _ in ()).throw(
        OSError(code, os.strerror(code))))
    report, paths = _prepare(tmp_path, "invalid")
    assert "mount point or on another filesystem" in report["findings"][-1]["message"]
    assert not paths["out_dir"].exists()


def test_unwritable_report_after_publish_exits_error_and_keeps_the_output(tmp_path, capsys):
    _sources(tmp_path / "sources")
    target = tmp_path / "report-is-a-directory"
    target.mkdir()
    paths = {"sources": tmp_path / "sources", "out_dir": tmp_path / "bundle", "report": target}
    assert gate_cli.main(_args("prepare-sources", **paths)) == 4
    assert "cannot write report" in capsys.readouterr().err
    assert _validate_bundle(paths["out_dir"], tmp_path / "validate.json") == 0
    assert not any(".mrmaliang-" in p.name for p in tmp_path.iterdir())


PAUSED_CLI = """
import sys, time
from pathlib import Path
from mrmaliang import gate_cli
release, ready = Path(sys.argv[1]), Path(sys.argv[2])
original = gate_cli.VERBS["prepare-sources"]
def paused(report, inputs, pandoc, out, engine=None):
    original(report, inputs, pandoc, out, engine)
    ready.write_text(str(out))
    while not release.exists():
        time.sleep(0.02)
gate_cli.VERBS["prepare-sources"] = paused
sys.exit(gate_cli.main(sys.argv[3:]))
"""


def _paused(tmp_path, name, sources, out):
    ready, release = tmp_path / f"{name}.ready", tmp_path / f"{name}.release"
    report = tmp_path / f"{name}.json"
    proc = subprocess.Popen([sys.executable, "-c", PAUSED_CLI, str(release), str(ready),
                             *_args("prepare-sources", sources=sources, out_dir=out, report=report)],
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    deadline = time.monotonic() + 60
    while not ready.exists():
        assert proc.poll() is None, proc.communicate()
        assert time.monotonic() < deadline
        time.sleep(0.02)
    return proc, release, report, Path(ready.read_text())


def test_concurrent_runs_never_clobber_each_others_output(tmp_path):
    """Re-check finding 4: two processes, one out_dir. The first to publish wins; the other errors."""
    first = _sources(tmp_path / "first", {"a.md": "# A\n\nAlpha.\n"})
    second = _sources(tmp_path / "second", {"b.md": "# B\n\nBeta.\n"})
    out = tmp_path / "bundle"
    proc, release, loser_report, staging = _paused(tmp_path, "loser", first, out)
    winner = subprocess.run([sys.executable, "-m", "mrmaliang.gate_cli",
                             *_args("prepare-sources", sources=second, out_dir=out,
                                    report=tmp_path / "winner.json")], capture_output=True, text=True, timeout=120)
    assert winner.returncode == 0, winner.stderr
    release.touch()
    proc.communicate(timeout=60)
    assert proc.returncode == 4
    loser = json.loads(loser_report.read_bytes())
    SCHEMA.validate(loser)
    assert loser["status"] == "error" and loser["outputs"] == []
    assert "Another run may have published there first" in loser["findings"][-1]["message"]
    won = json.loads((tmp_path / "winner.json").read_bytes())
    assert {row["path"]: row["sha256"] for row in won["outputs"]} == directory_files(out)
    assert [e.original_path for e in load_bundle(out).entries] == ["b.md"]
    assert _validate_bundle(out, tmp_path / "validate.json") == 0
    assert not staging.exists()


def test_sigint_removes_only_its_own_staging(tmp_path):
    _sources(tmp_path / "sources")
    sentinel = tmp_path / "unrelated.txt"
    sentinel.write_text("keep")
    out = tmp_path / "bundle"
    proc, _, report, staging = _paused(tmp_path, "run", tmp_path / "sources", out)
    proc.send_signal(signal.SIGINT)
    proc.communicate(timeout=60)
    assert proc.returncode != 0
    assert not staging.exists() and not out.exists() and not report.exists()
    assert sentinel.read_text() == "keep"


def test_sigkill_leaves_at_most_an_orphaned_staging_dir(tmp_path):
    _sources(tmp_path / "sources")
    sentinel = tmp_path / "unrelated.txt"
    sentinel.write_text("keep")
    out = tmp_path / "bundle"
    proc, _, report, staging = _paused(tmp_path, "run", tmp_path / "sources", out)
    proc.kill()
    proc.communicate(timeout=60)
    assert staging.is_dir() and staging.name.startswith(".bundle.mrmaliang-staging-")
    assert staging.stat().st_mode & 0o777 == 0o700
    assert not out.exists() and not report.exists() and sentinel.read_text() == "keep"
    # A later run publishes normally and leaves the orphan alone: it never cleans up other runs' dirs.
    again = {"sources": tmp_path / "sources", "out_dir": out, "report": tmp_path / "again.json"}
    assert gate_cli.main(_args("prepare-sources", **again)) == 0
    assert staging.is_dir() and _validate_bundle(out, tmp_path / "validate.json") == 0


def test_sigkill_during_the_placeholder_check_leaves_an_empty_out_dir_a_retry_accepts(tmp_path):
    """An absent out_dir exists as an empty placeholder only while the report path is checked against it. A
    SIGKILL in that window cannot be trapped: it leaves that empty 0700 directory and nothing else. The
    publish rule takes an absent or empty out_dir, so a retry with the same out_dir still publishes."""
    _sources(tmp_path / "sources")
    out = tmp_path / "bundle"
    killed = ("import os, signal, sys\nfrom mrmaliang import gate_cli\n"
              "gate_cli._open_report_dir = lambda *a: os.kill(os.getpid(), signal.SIGKILL)\n"
              "sys.exit(gate_cli.main(sys.argv[1:]))\n")
    args = _args("prepare-sources", sources=tmp_path / "sources", out_dir=out, report=tmp_path / "killed.json")
    proc = subprocess.run([sys.executable, "-c", killed, *args], capture_output=True, timeout=60)
    assert proc.returncode == -signal.SIGKILL
    assert out.is_dir() and not any(out.iterdir()) and out.stat().st_mode & 0o777 == 0o700
    assert not (tmp_path / "killed.json").exists()
    assert not list(tmp_path.glob(".bundle.mrmaliang-staging-*"))
    again = {"sources": tmp_path / "sources", "out_dir": out, "report": tmp_path / "again.json"}
    assert gate_cli.main(_args("prepare-sources", **again)) == 0
    assert _validate_bundle(out, tmp_path / "validate.json") == 0


# Finding 3: no network, and no writes outside the outputs.

LOGGING_PANDOC = PANDOC_STUB.replace(
    "  *) out=;",
    "  *) printf '%s\\n' \"$*\" \"TECTONIC_CACHE_DIR=$TECTONIC_CACHE_DIR\" \"TMPDIR=$TMPDIR\" >> \"$0.log\"\n"
    "     out=;")


def test_render_keeps_caches_and_temp_files_inside_staging(tmp_path, bin_dir, monkeypatch):
    outside = tmp_path / "outside"
    for name in ("MPLCONFIGDIR", "XDG_CACHE_HOME", "TMPDIR"):
        monkeypatch.setenv(name, str(outside / name))
    _stub(bin_dir / "tectonic", TECTONIC_STUB)
    (bin_dir / "pandoc").write_text(LOGGING_PANDOC)
    report, _ = _render(_manuscript(tmp_path / "paper"))
    assert report["delivery"] == "complete"
    assert not outside.exists()
    log = (bin_dir / "pandoc.log").read_text().splitlines()
    pdf = log.index(next(line for line in log if "-o manuscript.pdf" in line))
    assert "--pdf-engine-opt=--only-cached" in log[pdf]
    assert log[pdf + 1] == f"TECTONIC_CACHE_DIR={tmp_path / 'tectonic-cache'}"
    tmpdir = Path(log[pdf + 2].removeprefix("TMPDIR="))
    assert tmpdir.name == "tmp" and ".mrmaliang-" in tmpdir.parent.parent.name and not tmpdir.exists()
    assert os.environ["MPLCONFIGDIR"] == str(outside / "MPLCONFIGDIR")


def test_render_blocks_when_tectonic_has_no_offline_cache(tmp_path, bin_dir, monkeypatch):
    _stub(bin_dir / "tectonic", TECTONIC_STUB)
    missing = tmp_path / "no-cache"
    monkeypatch.setenv("TECTONIC_CACHE_DIR", str(missing))
    report, _ = _render(_manuscript(tmp_path / "paper", figure=False), "blocked")
    assert any(f["id"] == "env.pdf_engine" and str(missing) in f["message"] for f in report["findings"])
    assert not missing.exists()


def test_native_pdf_args_stay_online():
    assert tools.pdf_args(("tectonic", "/t")) == ["--pdf-engine=/t", "--pdf-engine-opt=--untrusted"]
    assert tools.pdf_args(("tectonic", "/t"), offline=True)[-1] == "--pdf-engine-opt=--only-cached"


class _RecordingPandoc(tools.Pandoc):
    """Records each launch (argv, cwd, timeout, env) and writes the requested output, launching nothing."""

    def __init__(self):
        super().__init__(path="/stub/pandoc", blocked=None, version=(3, 14))
        self.calls = []

    def run(self, args, cwd=Path("."), timeout=60, input=None, env=None):
        self.calls.append((args, cwd, timeout, env))
        (cwd / args[args.index("-o") + 1]).write_text("rendered\n")
        return subprocess.CompletedProcess(args, 0, b"", b"")


@pytest.mark.parametrize("engine, engine_args", [
    ("xelatex", ["--pdf-engine=/e/xelatex", "--pdf-engine-opt=-no-shell-escape", "--pdf-engine-opt=-halt-on-error"]),
    ("tectonic", ["--pdf-engine=/e/tectonic", "--pdf-engine-opt=--untrusted"]),
])
def test_native_render_format_argv_and_environment(tmp_path, monkeypatch, engine, engine_args):
    """The native defaults of `_render_format` (citeproc, the frozen engine, TEX_ENV only, online Tectonic)
    are pinned, so the standalone seams cannot drift into the native path."""
    from mrmaliang import export

    monkeypatch.setattr(tools, "pdf_engine", lambda home: (engine, f"/e/{engine}"))
    (tmp_path / "manuscript.md").write_text("# Title\n")
    pandoc = _RecordingPandoc()
    assert export._render_format(None, tmp_path, "html", pandoc) == "ok"
    assert export._render_format(None, tmp_path, "pdf", pandoc) == "ok"
    base = ["manuscript.md", "--citeproc", "--bibliography", "references.json", "-s", "--metadata",
            "pagetitle=Manuscript"]
    assert pandoc.calls == [
        (base + ["--math-method=mathml", "-o", "manuscript.html"], tmp_path, 120, None),
        (base + engine_args + ["--include-in-header=.pdf-header.tex", "-o", "manuscript.pdf"], tmp_path, 300,
         tools.TEX_ENV),
    ]
    assert tools.TEX_ENV == {"openin_any": "p", "openout_any": "p", "shell_escape": "f"}


# Finding 4: missing assets make the delivery partial.

def test_render_with_missing_asset_directories_is_partial(tmp_path, bin_dir):
    _stub(bin_dir / "tectonic", TECTONIC_STUB)
    root = _manuscript(tmp_path / "paper", figure=False)
    (root / "manuscript.md").write_text("# Results\n\nSee @fig:gone and @tbl:gone.\n\n{{figure:gone}}\n\n"
                                        "{{table:gone}}\n")
    report, _ = _render(root)
    assert report["delivery"] == "partial"
    assets = [f for f in report["findings"] if f["id"] == "render.assets"]
    assert {f["message"] for f in assets} == {"missing figure asset gone", "missing table asset gone"}
    assert {f["severity"] for f in assets} == {"warning"}


def test_render_delivery_follows_the_asset_problem_list_not_message_text(tmp_path, bin_dir, monkeypatch):
    """Rewording an asset problem keeps the delivery partial, and a cross-reference warning that merely reads
    like a missing asset stays advisory: delivery comes from which list a problem is in."""
    from mrmaliang import export

    expand = export.expand_document

    def reworded(*args, asset_problems, **kwargs):
        body, problems, xref_problems = expand(*args, asset_problems=asset_problems, **kwargs)
        asset_problems[:] = [f"placeholder {n} has no asset" for n in range(len(asset_problems))]
        return body, problems, [*xref_problems, "missing figure asset decoy"]

    monkeypatch.setattr(export, "expand_document", reworded)
    _stub(bin_dir / "tectonic", TECTONIC_STUB)
    root = _manuscript(tmp_path / "paper", figure=False)
    (root / "manuscript.md").write_text("# Results\n\nSee @fig:gone.\n\n{{figure:gone}}\n")
    report, _ = _render(root)
    assert report["delivery"] == "partial"
    by_id = {}
    for finding in report["findings"]:
        by_id.setdefault(finding["id"], []).append(finding["message"])
    assert by_id["render.assets"] == ["placeholder 0 has no asset"]
    assert "missing figure asset decoy" in by_id["render.cross-references"]

    (root / "manuscript.md").write_text("# Results\n\nNo assets here.\n")
    report, _ = _render(root, name="clean")
    assert report["delivery"] == "complete"
    assert "missing figure asset decoy" in [f["message"] for f in report["findings"]]


def test_native_expansion_keeps_asset_problems_in_its_lists():
    """Without `asset_problems` (the native default) missing assets stay among the cross-reference problems."""
    from mrmaliang import xref

    md = "See @fig:gone.\n\n{{figure:gone}}\n"
    assert xref.rewrite(md, xref.AssetIndex())[1] == ["missing figure asset gone"]
    sink = []
    assert xref.rewrite(md, xref.AssetIndex(), asset_problems=sink)[1] == [] and sink == ["missing figure asset gone"]


# Finding 5: an engine must identify itself, and a frozen record must state its engine.

@pytest.mark.parametrize("banner", ["1.2.3", "pdfTeX 3.14159265", ""])
def test_render_blocks_an_engine_without_its_banner(tmp_path, bin_dir, banner):
    _stub(bin_dir / "tectonic", f"#!/bin/sh\nprintf '{banner}\\n'\n")
    report, _ = _render(_manuscript(tmp_path / "paper", figure=False), "blocked")
    assert any(f["id"] == "env.pdf_engine" and "does not identify tectonic" in f["message"]
               for f in report["findings"])


def test_render_blocks_a_frozen_record_without_a_pdf_engine_entry(tmp_path, bin_dir, monkeypatch):
    record = _frozen(tmp_path, monkeypatch, bin_dir / "pandoc", None)
    data = json.loads(record.read_text())
    del data["pdf_engine"]
    record.write_text(json.dumps(data))
    report, _ = _render(_manuscript(tmp_path / "paper", figure=False), "blocked")
    assert any(f["id"] == "env.pdf_engine" and str(record) in f["message"] and "no pdf_engine entry" in f["message"]
               for f in report["findings"])


# Finding 6: captions follow the asset kind.

def test_render_captions_follow_the_asset_kind(tmp_path, bin_dir):
    root = _manuscript(tmp_path / "paper")
    spec = root / "assets" / "figures" / "data" / "spec.json"
    spec.write_text(json.dumps({**FIGURE_SPEC, "qualitative": True}))
    table = root / "assets" / "tables" / "notes"
    table.mkdir(parents=True)
    (table / "table.csv").write_text("model,verdict\nA,fast\n")
    (table / "spec.json").write_text(json.dumps({"caption": "Verdicts.", "qualitative": True, "columns": [
        {"name": "model", "kind": "text"}, {"name": "verdict", "kind": "text"}]}))
    with (root / "manuscript.md").open("a") as stream:
        stream.write("\nSee @tbl:notes.\n\n{{table:notes}}\n")
    _, paths = _render(root)
    body = (paths["out_dir"] / "manuscript.md").read_text()
    assert "Measurements [unaudited data]" in body and "Measurements [qualitative]" not in body
    assert "Verdicts. [qualitative]" in body


# Re-check finding 1: network: false holds for every tool a standalone producer launches.

PROXY_LOGGING_PANDOC = PANDOC_STUB.replace(
    "  *) out=;",
    "  *) /usr/bin/env | /usr/bin/grep -iE '^(https?|all|ftp|no)_proxy=' | /usr/bin/sort >> \"$0.env\"; echo --- >> \"$0.env\"\n"
    "     out=;")


def test_render_routes_every_tool_through_a_dead_loopback_proxy(tmp_path, bin_dir, monkeypatch):
    monkeypatch.setenv("NO_PROXY", "*")
    monkeypatch.setenv("https_proxy", "http://proxy.example:3128")
    _stub(bin_dir / "tectonic", TECTONIC_STUB)
    (bin_dir / "pandoc").write_text(PROXY_LOGGING_PANDOC)
    report, _ = _render(_manuscript(tmp_path / "paper", figure=False))
    assert report["delivery"] == "complete"
    runs = [chunk.split() for chunk in (bin_dir / "pandoc.env").read_text().split("---")[:-1]]
    expected = sorted(f"{name}={tools.OFFLINE_PROXY}" for name in gate_cli.PROXY_VARS)
    assert runs and all(sorted(run) == expected for run in runs)  # no NO_PROXY, every proxy is the dead one
    assert os.environ["NO_PROXY"] == "*" and os.environ["https_proxy"] == "http://proxy.example:3128"
    assert tools.OFFLINE_PROXY.startswith("http://127.0.0.1:")


@pytest.fixture
def real_tectonic(tmp_path, monkeypatch, pandoc):
    """Real Pandoc and Tectonic only (skipped without them; CI's test job has both)."""
    tectonic = shutil.which("tectonic")
    if not tectonic:
        pytest.skip("tectonic not available")
    bin_dir = tmp_path / "real-bin"
    bin_dir.mkdir()
    os.symlink(pandoc, bin_dir / "pandoc")
    os.symlink(tectonic, bin_dir / "tectonic")
    monkeypatch.setenv("PATH", str(bin_dir))
    monkeypatch.delenv("MRMALIANG_HOME", raising=False)
    cache = tmp_path / "tectonic-cache"
    cache.mkdir()
    monkeypatch.setenv("TECTONIC_CACHE_DIR", str(cache))
    return cache


class _RecordingProxy:
    """A loopback HTTP proxy that records every request and forwards nothing."""

    def __enter__(self):
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        from threading import Thread

        requests = self.requests = []

        class Handler(BaseHTTPRequestHandler):
            def do_CONNECT(self):
                requests.append((self.command, self.path))
                self.send_error(502, "records requests and forwards nothing")
            do_GET = do_HEAD = do_CONNECT

            def log_message(self, *args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        Thread(target=self.server.serve_forever, daemon=True).start()
        return self

    def __exit__(self, *exc):
        self.server.shutdown()
        self.server.server_close()


def _request_through_env_proxy(url="http://mrmaliang-offline.invalid/probe"):
    """Send one proxy-aware request (urllib reads *_proxy from the environment). The target host is never
    resolved: an HTTP proxy receives the full URL. Returns the HTTP status, or None if nothing answered."""
    import urllib.error
    import urllib.request

    opener = urllib.request.build_opener(urllib.request.ProxyHandler())
    try:
        with opener.open(url, timeout=5) as response:
            return response.status
    except urllib.error.HTTPError as exc:
        return exc.code
    except urllib.error.URLError:
        return None


def test_offline_proxy_guard_intercepts_a_request(tmp_path, monkeypatch):
    """Positive control for the network guard: inside the sandbox a proxy-aware client sends its request to
    the offline proxy. Pointing that proxy at a loopback recorder shows the request lands there; with the
    real dead port nothing answers. No request leaves the machine."""
    for name in (*gate_cli.PROXY_VARS, *gate_cli.NO_PROXY_VARS):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("NO_PROXY", "*")  # the caller exempted every host; the sandbox must undo that
    with _RecordingProxy() as offline_proxy, monkeypatch.context() as patch:
        patch.setattr(tools, "OFFLINE_PROXY", offline_proxy.url)
        with gate_cli._sandbox(tmp_path / "work"):
            assert _request_through_env_proxy() == 502
    assert offline_proxy.requests == [("GET", "http://mrmaliang-offline.invalid/probe")]
    with gate_cli._sandbox(tmp_path / "work"):
        assert os.environ["HTTP_PROXY"] == tools.OFFLINE_PROXY
        assert _request_through_env_proxy() is None  # the dead loopback port refuses the connection


def test_real_tectonic_with_an_empty_cache_sends_nothing(tmp_path, real_tectonic, monkeypatch):
    """The reviewer's loopback-proxy repro: the caller's proxy must see no CONNECT from a standalone render."""
    with _RecordingProxy() as caller_proxy:
        for name in gate_cli.PROXY_VARS:
            monkeypatch.setenv(name, caller_proxy.url)
        monkeypatch.delenv("NO_PROXY", raising=False)
        # Positive control: the recorder does see a request sent through the caller's proxy settings.
        assert _request_through_env_proxy() == 502 and len(caller_proxy.requests) == 1
        caller_proxy.requests.clear()
        report, _ = _render(_manuscript(tmp_path / "paper", figure=False), "blocked")
    assert caller_proxy.requests == []
    assert report["findings"][-1]["id"] == "render.pdf"


def test_real_tectonic_honours_the_proxy_it_is_given(tmp_path, real_tectonic, monkeypatch):
    """Why the dead proxy is enough: Tectonic sends its bundle request to the proxy in its environment.
    Pointing the offline proxy at a recorder shows the attempt lands there, never on the network."""
    with _RecordingProxy() as offline_proxy:
        monkeypatch.setattr(tools, "OFFLINE_PROXY", offline_proxy.url)
        _render(_manuscript(tmp_path / "paper", figure=False), "blocked")
    assert offline_proxy.requests and all(method == "CONNECT" for method, _ in offline_proxy.requests)


# Re-check finding 8: cache paths are absolute before probing and launching.

def test_relative_tectonic_cache_dir_is_made_absolute(tmp_path, bin_dir, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("TECTONIC_CACHE_DIR", "tectonic-cache")
    assert tools.tectonic_cache_dir(dict(os.environ)) == tmp_path / "tectonic-cache"
    _stub(bin_dir / "tectonic", TECTONIC_STUB)
    (bin_dir / "pandoc").write_text(LOGGING_PANDOC)
    _render(_manuscript(tmp_path / "paper", figure=False))
    assert f"TECTONIC_CACHE_DIR={tmp_path / 'tectonic-cache'}" in (bin_dir / "pandoc.log").read_text().splitlines()


@pytest.mark.parametrize("name", ["tectonic", "Tectonic"])
def test_default_tectonic_cache_dir_finds_either_spelling(tmp_path, monkeypatch, name):
    """CI's Tectonic 0.17 keeps its cache in ~/.cache/tectonic (lowercase); older releases used Tectonic."""
    monkeypatch.setattr(tools.sys, "platform", "linux")
    (tmp_path / "xdg" / name).mkdir(parents=True)
    environ = {"HOME": str(tmp_path / "home"), "XDG_CACHE_HOME": str(tmp_path / "xdg")}
    found = tools.tectonic_cache_dir(environ)
    # Exact on a case-sensitive filesystem; on a case-insensitive one either spelling names the same directory.
    assert found.parent == tmp_path / "xdg" and found.is_dir() and found.samefile(tmp_path / "xdg" / name)
    assert tools.tectonic_cache_dir({"HOME": str(tmp_path / "none")}) == tmp_path / "none" / ".cache" / "tectonic"


def _offline_check():
    import importlib.util
    path = Path(__file__).parents[1] / "scripts" / "offline_render_check.py"
    spec = importlib.util.spec_from_file_location("offline_render_check", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


GOOD = {"empty": (3, "blocked", False), "stale": (0, "pass", True), "fresh": (0, "pass", True)}


@pytest.mark.parametrize("case, outcome", [
    (None, None),
    ("empty", (0, "pass", True)),
    ("empty", (3, "blocked", True)),
    ("stale", (3, "blocked", False)),
    ("fresh", (0, "pass", False)),
    ("fresh", (4, "error", False)),
])
def test_offline_render_check_asserts_the_exact_outcome_per_cache(tmp_path, monkeypatch, capsys, case, outcome):
    """Review 3, finding 5: an empty cache must be blocked with no PDF; stale and fresh must pass with one."""
    module = _offline_check()
    warm = tmp_path / "warm"
    warm.mkdir()
    (warm / "format.fmt").write_text("synthetic")
    monkeypatch.setattr(module.shutil, "which", lambda name: f"/stub/{name}")
    monkeypatch.setattr(module.tools, "tectonic_cache_dir", lambda environ: warm)
    outcomes = {**GOOD, **({case: outcome} if case else {})}

    def render(cli, root, name, cache, redirect=None):
        code, status, pdf = outcomes[name]
        outputs = [{"path": "manuscript.pdf"}] if pdf else []
        return code, {"status": status, "outputs": outputs, "findings": [{"message": "synthetic"}]}, []

    monkeypatch.setattr(module, "render", render)
    code = module.main(["mrmaliang"])
    out = capsys.readouterr().out
    if case is None:
        assert code == 0 and "offline: ok" in out
    else:
        assert code == 1 and f"FAIL: {case} cache render" in out and "offline: ok" not in out
