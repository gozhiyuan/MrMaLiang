"""Spec §8 adversarial fixtures: each ends with research_ready False for the named reason, draft delivered."""
import hashlib
import json
from pathlib import Path

import pytest

from mrmaliang import app, checks, research
from mrmaliang.provenance import attest
from conftest import GOOD_DRAFT, fake_writes, make_pdf
from test_app_research import FULL, review_files
from assets_helpers import make_figure, make_table

MD = GOOD_DRAFT["out/manuscript.md"]


def run(settings, monkeypatch, source_file, files, ledger=FULL, sources=None, attest_src=True, q="adv"):
    if attest_src:
        attest(settings.home, "source", "src01", "t", hashlib.sha256(source_file.read_bytes()).hexdigest())
    fake_writes(monkeypatch, {**GOOD_DRAFT, **files, **review_files(ledger)})
    r = app.draft(settings, q, sources or [source_file], mode="research")
    assert r["export"] is not None and (r["export"] / "manuscript.md").exists()
    rd = r["research"]["readiness"]
    assert rd["research_ready"] is False
    return r, rd


def asset_files(tmp_path, builder, **kw):
    out = tmp_path / "assetsrc"
    d = builder(out, **kw)
    files = {}
    for f in d.rglob("*"):
        if f.is_file():
            files["out/" + str(f.relative_to(out))] = f.read_text()
    return files


def test_fabricated_citation_key(settings, source_file, monkeypatch):
    r, rd = run(settings, monkeypatch, source_file, {"out/manuscript.md": MD.replace("[@src01, ll. 3]", "[@smith2020]")},
                ledger=[])
    assert rd["manuscript_complete"]["pass"] is False
    assert rd["citation_identity"]["pass"] is False


@pytest.mark.usefixtures("frozen_pandoc")
def test_unsupported_central_claim(settings, source_file, monkeypatch):
    ledger = [dict(x) for x in FULL]
    ledger[2] = {**ledger[2], "verdict": "insufficient_evidence", "severity": "minor"}
    r, rd = run(settings, monkeypatch, source_file, {}, ledger=ledger)
    assert rd["review_findings"]["pass"] is False and "support:s:1" in rd["review_findings"]["items"]
    assert rd["citation_identity"]["pass"] and rd["review_coverage"]["pass"] and rd["asset_checks"]["pass"]


def test_missing_full_text(settings, source_file, monkeypatch, tmp_path):
    scan = make_pdf(tmp_path / "scan.pdf", ["", ""], image_only=True)
    md = MD + "\nAn image-only paper says otherwise [@src02, p. 1].\n"
    r, rd = run(settings, monkeypatch, source_file, {"out/manuscript.md": md}, sources=[source_file, scan])
    assert rd["manuscript_complete"]["pass"] is False
    assert any("no text" in p for p in rd["manuscript_complete"]["items"])
    assert rd["citation_identity"]["pass"] is False


def test_contradictory_sources(settings, source_file, monkeypatch):
    ledger = [dict(x) for x in FULL]
    ledger[3] = {**ledger[3], "verdict": "contradicted", "severity": "major"}
    r, rd = run(settings, monkeypatch, source_file, {}, ledger=ledger)
    assert rd["review_findings"]["pass"] is False and "cite:1" in rd["review_findings"]["items"]


def test_invented_chart_data_with_plausible_provenance(settings, source_file, monkeypatch, tmp_path):
    prov = {"rows": [{"rows": "all", "source_key": "src01", "locator": "ll. 3-4"}], "transformations": []}
    files = asset_files(tmp_path, make_figure, fid="lat", rows="model,ms\nA,4\nB,11\n", provenance=prov)
    files["out/manuscript.md"] = MD + "\nSee @fig:lat.\n\n{{figure:lat}}\n"
    ledger = FULL + [{"finding_id": "c3", "obligation": "classify:s:3", "classification": "non_claim"},
                     {"finding_id": "a1", "obligation": "asset:fig:lat", "verdict": "supported"}]
    r, rd = run(settings, monkeypatch, source_file, files, ledger=ledger)
    assert rd["asset_checks"]["pass"] is False and "fig:lat" in rd["asset_checks"]["items"]
    assert "[unaudited data]" in (r["export"] / "manuscript.md").read_text()


@pytest.mark.usefixtures("frozen_pandoc")
def test_inconsistent_table_totals(settings, source_file, monkeypatch, tmp_path):
    with source_file.open("a") as source:
        source.write("A: 4 items\nB: 7 items\nTotal: 12 items\n")
    prov = {"rows": [{"rows": "all", "source_key": "src01", "locator": "ll. 5-7"}], "transformations": []}
    files = asset_files(tmp_path, make_table, tid="t", rows="part,n\nA,4\nB,7\nTotal,12\n", provenance=prov,
                        aggregation=[{"type": "sum", "of_rows": [0, 1], "equals_row": 2, "columns": ["n"],
                                      "tolerance": 0}])
    files["out/manuscript.md"] = MD + "\nSee @tbl:t.\n\n{{table:t}}\n"
    r, rd = run(settings, monkeypatch, source_file, files, ledger=FULL)
    assert rd["asset_checks"]["pass"] is False and rd["asset_checks"]["items"] == ["tbl:t"]
    assert rd["data_status"]["tbl:t"] == "evidence_checked"
    table = checks.load_checks(Path(rd["checks_dir"]))["tables"].failures()["tbl:t"]
    assert "aggregation failed: row 2 n = 12 but sum of rows [0, 1] = 11" in table["message"]


def test_broken_equation_reference(settings, source_file, monkeypatch):
    files = {"out/manuscript.md": MD + "\nAs shown in @eq:missing, latency is bounded.\n"}
    r, rd = run(settings, monkeypatch, source_file, files, ledger=FULL)
    assert rd["asset_checks"]["pass"] is False
    assert any("eq:missing" in i for i in rd["asset_checks"]["items"])


@pytest.mark.usefixtures("frozen_pandoc")
def test_stale_review_after_revision(settings, source_file, monkeypatch):
    attest(settings.home, "source", "src01", "t", hashlib.sha256(source_file.read_bytes()).hexdigest())
    fake_writes(monkeypatch, {**GOOD_DRAFT, **review_files(FULL)})
    d = app.draft(settings, "adv-stale", [source_file], mode="research")
    assert d["research"]["readiness"]["research_ready"] is True
    revised = {**GOOD_DRAFT, "out/manuscript.md": MD.replace("as fast", "as fast enough"), "out/changes.md": "-"}
    fake_writes(monkeypatch, revised)
    assert app.revise(settings, d["run_id"], "Tweak.")["status"] == "completed"
    rd = research.current_readiness(settings, d["run_id"])
    assert rd["research_ready"] is False and rd["review_coverage"]["reason"] == "stale"
