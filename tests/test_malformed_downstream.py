"""F07: malformed assets produce structured false readiness downstream, never an exception."""
import json

import pytest

from mrmaliang import app, assessment, package, research, review, tools
from mrmaliang.items import inventory
from conftest import GOOD_DRAFT, fake_writes

MD = GOOD_DRAFT["out/manuscript.md"] + "\nSee @tbl:t and @fig:f.\n\n{{table:t}}\n\n{{figure:f}}\n"


@pytest.mark.parametrize("spec_text", ["{not valid json", "[1, 2]", None])
def test_assessment_and_obligations_survive_malformed_assets(settings, source_file, monkeypatch, spec_text):
    files = {**GOOD_DRAFT, "out/manuscript.md": MD, "out/assets/tables/t/table.csv": "item,value\nA,4\n",
             "out/assets/figures/f/data.csv": "x,y\n1,2\n"}
    if spec_text is not None:
        files["out/assets/tables/t/spec.json"] = spec_text
        files["out/assets/figures/f/spec.json"] = spec_text
    fake_writes(monkeypatch, files)
    d = app.draft(settings, f"F07 {spec_text}?", [source_file])
    assert d["export"] is not None
    rd = assessment.assess(settings, d["run_id"])
    assert rd["research_ready"] is False and rd["asset_checks"]["pass"] is False
    from malaclaw import artifacts
    meta = json.loads((d["export"] / "export.json").read_text())
    out = artifacts.artifact_path(settings.home, meta["artifact_sha"])
    obs = review.base_obligations(inventory((out / "manuscript.md").read_text(), out), out)
    assert "asset:tbl:t" in obs and "asset:fig:f" in obs  # kept conservatively, never dropped


def test_review_and_package_report_instead_of_crashing(settings, source_file, monkeypatch, pandoc):
    tools.doctor(settings.home, pandoc_path=pandoc)
    files = {**GOOD_DRAFT, "out/manuscript.md": MD, "out/assets/tables/t/table.csv": "item,value\nA,4\n",
             "out/assets/tables/t/spec.json": "{bad"}
    fake_writes(monkeypatch, files)
    d = app.draft(settings, "F07 downstream?", [source_file])
    p = package.build(settings, d["run_id"])
    assert p["ok"] is False and p["readiness"]["submission_ready"] is False
    fake_writes(monkeypatch, {"out/review/ledger.jsonl": "", "out/review/report.md": "# r"})
    r = research.research_review(settings, d["run_id"])
    assert r["readiness"]["research_ready"] is False


def test_missing_placeholder_directory_keeps_obligation(tmp_path):
    it = inventory("# A\n\nSee @tbl:gone.\n\n{{table:gone}}\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n: Inline {#tbl:inl}\n", tmp_path)
    obs = review.base_obligations(it, tmp_path)
    assert "asset:tbl:gone" in obs and "asset:tbl:inl" not in obs
