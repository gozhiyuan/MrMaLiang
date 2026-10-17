import json
from pathlib import Path

import pytest

from mrmaliang import checks, export, tools
from mrmaliang.sources import prepare_bundle
from assets_helpers import make_figure

MD = "# Intro {#sec:intro}\n\nLatency is shown in @fig:lat [@src01, ll. 3-4].\n\n{{figure:lat}}\n"
PROV = {"rows": [{"rows": "all", "source_key": "src01", "locator": "ll. 3-4"}], "transformations": []}


@pytest.fixture
def setup(tmp_path, home):
    src = tmp_path / "a.md"
    src.write_text("# Results\n\nModel A had latency 4 ms.\nModel B had latency 7 ms.\n")
    b = prepare_bundle([src], tmp_path / "b")
    out = tmp_path / "out"
    out.mkdir()
    (out / "manuscript.md").write_text(MD)
    (out / "completion.json").write_text('{"title": "T", "sections": ["Intro"]}')
    make_figure(out, "lat", provenance=PROV)
    res = checks.run_checks(out, b, None, dest=tmp_path / "checks")
    return home, b, out, res, tmp_path / "checks"


def ex(setup, problems=(), formats=("md",)):
    home, b, out, res, cdir = setup
    return export.export_version(home, "run-x", out, b, usage={"invocations": {"value": 1, "known": True}},
                                 checks=res, checks_dir=cdir, problems=list(problems), formats=formats)


def test_export_creates_new_version_each_time(setup):
    v1, v2 = ex(setup), ex(setup)
    assert (v1.name, v2.name) == ("v1", "v2")
    assert export.current_version(setup[0], "run-x") == v2
    meta = json.loads((v1 / "export.json").read_text())
    assert meta["status"] == "complete" and meta["version"] == 1 and len(meta["manuscript_sha"]) == 64


def test_export_contents(setup):
    v = ex(setup)
    md = (v / "manuscript.md").read_text()
    assert md.startswith("> Unqualified draft — not reviewed for scientific accuracy.")
    assert "[Figure 1](#fig-lat)" in md and "{#fig-lat}" in md
    assert (v / "assets" / "figures" / "lat" / "figure.png").exists()
    assert (v / "manuscript.source.md").read_text() == MD
    refs = json.loads((v / "references.json").read_text())
    assert refs[0]["id"] == "src01"
    assert "src01" in (v / "sources.md").read_text()
    report = (v / "delivery-report.md").read_text()
    assert "invocations: 1" in report and "complete" in report
    assert (v / "checks" / "figures.json").exists()


def test_export_header_partial(setup):
    v = ex(setup, problems=["unknown citation key @ghost (cite:3, s:2)"])
    assert "> Partial — see delivery-report.md." in (v / "manuscript.md").read_text()
    assert "@ghost" in (v / "delivery-report.md").read_text()
    assert json.loads((v / "export.json").read_text())["status"] == "partial"


def test_unaudited_caption_suffix(setup):
    home, b, out, res, cdir = setup
    (out / "assets" / "figures" / "lat" / "provenance.json").unlink()
    res = checks.run_checks(out, b, None, dest=cdir)
    v = export.export_version(home, "run-x", out, b, usage={}, checks=res, checks_dir=cdir, problems=[])
    assert "[unaudited data]" in (v / "manuscript.md").read_text()


def test_pdf_failure_keeps_markdown(setup, pandoc):
    home = setup[0]
    tools.doctor(home, pandoc_path=pandoc)
    data = json.loads(home.tools_path.read_text())
    data["pdf_engine"] = {"name": "xelatex", "path": "/usr/bin/false", "sha256": tools.sha_file("/usr/bin/false")}
    home.tools_path.write_text(json.dumps(data))
    v = ex(setup, formats=("md", "pdf"))
    meta = json.loads((v / "export.json").read_text())
    assert meta["formats"]["pdf"].startswith("error") and (v / "manuscript.md").exists()
    assert "pdf" in (v / "delivery-report.md").read_text().lower()


def test_html_export_crossrefs(setup, pandoc):
    tools.doctor(setup[0], pandoc_path=pandoc)
    v = ex(setup, formats=("md", "html"))
    html = (v / "manuscript.html").read_text()
    assert 'href="#fig-lat"' in html and "Results" in html  # bibliography rendered from references.json


def test_half_written_export_ignored(setup):
    home = setup[0]
    (home.exports / "run-x" / ".tmp-dead").mkdir(parents=True)
    (home.exports / "run-x" / ".tmp-dead" / "manuscript.md").write_text("half")
    assert export.current_version(home, "run-x") is None
    assert ex(setup).name == "v1"
