"""T08: readiness is recomputed from current dependencies; valid asset review promotes uncheckable data."""
import json
from pathlib import Path

import pytest

from malaclaw import jobs
from malaclaw.store import Store
from mrmaliang import app, assessment, brief, checks, research, tools
from mrmaliang.provenance import attest
from conftest import GOOD_DRAFT, fake_writes
from test_app_research import FULL, drafted, review_files

MD = GOOD_DRAFT["out/manuscript.md"] + "\nCounts are in @tbl:t.\n\n{{table:t}}\n"


def table_files(rows="part,n\nA,4\n", locator="Figure 3"):
    return {"out/assets/tables/t/table.csv": rows,
            "out/assets/tables/t/spec.json": json.dumps({"caption": "Counts.", "columns": [
                {"name": "part", "kind": "text"}, {"name": "n", "kind": "number", "units": "items"}]}),
            "out/assets/tables/t/provenance.json": json.dumps(
                {"rows": [{"rows": "all", "source_key": "src01", "locator": locator}]})}


def ledger_for(items_extra):
    # GOOD_DRAFT + table: s:1 cited claim, s:2 interpretation, s:3 "Counts are in ..." , s:4 caption, s:5 row
    return FULL + [
        {"finding_id": "c3", "obligation": "classify:s:3", "classification": "non_claim"},
        {"finding_id": "c4", "obligation": "classify:s:4", "classification": "non_claim"},
        {"finding_id": "c5", "obligation": "classify:s:5", "classification": "attributed_finding"},
        {"finding_id": "s5", "obligation": "support:s:5", "verdict": "supported", "severity": "none",
         "evidence": [{"source_key": "src01", "locator": "ll. 3"}], "explanation": "A is reported"},
    ] + items_extra


ASSET_OK = [{"finding_id": "a1", "obligation": "asset:tbl:t", "verdict": "supported", "severity": "none",
             "evidence": [{"source_key": "src01", "locator": "ll. 3"}], "explanation": "Figure 3 shows A=4"}]


def setup(settings, source_file, monkeypatch, q, rows="part,n\nA,4\n", locator="Figure 3"):
    import hashlib
    attest(settings.home, "source", "src01", "t", hashlib.sha256(source_file.read_bytes()).hexdigest())
    fake_writes(monkeypatch, {**GOOD_DRAFT, "out/manuscript.md": MD, **table_files(rows, locator)})
    return app.draft(settings, q, [source_file])


@pytest.mark.usefixtures("frozen_pandoc")
def test_supported_asset_review_promotes_uncheckable_data(settings, source_file, monkeypatch):
    d = setup(settings, source_file, monkeypatch, "T08a?")
    before = assessment.assess(settings, d["run_id"])
    assert before["asset_checks"]["pass"] is False  # declared, host cannot check "Figure 3"
    fake_writes(monkeypatch, review_files(ledger_for(ASSET_OK)))
    r = research.research_review(settings, d["run_id"])
    assert r["coverage"]["partial"] is False, r["coverage"]
    now = assessment.assess(settings, d["run_id"])
    assert now["asset_checks"]["pass"] is True, now["asset_checks"]
    assert now["research_ready"] is True, now
    assert "review_checked" in json.dumps(now["data_status"])
    assert r["readiness"]["assessment_id"] == now["assessment_id"]


def test_host_mismatch_stays_blocking(settings, source_file, monkeypatch):
    d = setup(settings, source_file, monkeypatch, "T08b?", rows="part,n\nA,99\n", locator="ll. 3")
    fake_writes(monkeypatch, review_files(ledger_for(ASSET_OK)))
    research.research_review(settings, d["run_id"])
    attest(settings.home, "data", "tbl:t", "me", "anything")
    now = assessment.assess(settings, d["run_id"])
    assert now["asset_checks"]["pass"] is False and now["research_ready"] is False


@pytest.mark.usefixtures("frozen_pandoc")
def test_identity_attestation_refreshes_without_model_call(settings, source_file, monkeypatch):
    fake_writes(monkeypatch, {**GOOD_DRAFT, **review_files(FULL)})
    d = app.draft(settings, "T08c?", [source_file], mode="research")
    assert d["research"]["readiness"]["citation_identity"]["pass"] is False
    calls = jobs.status(Store(settings.home), settings.home, d["run_id"])["usage"]["invocations"]["value"]
    import hashlib
    attest(settings.home, "source", "src01", "t", hashlib.sha256(source_file.read_bytes()).hexdigest())
    now = assessment.assess(settings, d["run_id"])
    assert now["citation_identity"]["pass"] is True and now["research_ready"] is True
    assert jobs.status(Store(settings.home), settings.home, d["run_id"])["usage"]["invocations"]["value"] == calls


def test_missing_frozen_pandoc_blocks_readiness(settings, source_file, monkeypatch, tmp_path, pandoc):
    frozen = tmp_path / "frozen-pandoc"
    frozen.symlink_to(pandoc)
    tools.doctor(settings.home, str(frozen))
    d = drafted(settings, source_file, monkeypatch, "Missing Pandoc?")
    fake_writes(monkeypatch, review_files(FULL))
    before = research.research_review(settings, d["run_id"])["readiness"]
    assert before["research_ready"] is True

    frozen.unlink()
    after = assessment.assess(settings, d["run_id"])
    assert after["assessment_id"] != before["assessment_id"]
    assert after["asset_checks"]["pass"] is False and not after["research_ready"]
    assert "Pandoc" in after["asset_checks"]["reason"]
    content = checks.load_checks(Path(after["checks_dir"]))["content"]
    assert not content.passed() and "Pandoc" in content.failures()["markdown"]["message"]


def test_rubric_change_makes_review_stale(settings, source_file, monkeypatch):
    d = setup(settings, source_file, monkeypatch, "T08d?")
    fake_writes(monkeypatch, review_files(ledger_for(ASSET_OK)))
    research.research_review(settings, d["run_id"])
    monkeypatch.setattr(brief, "rubric_sha", lambda: "changed-rubric")
    now = assessment.assess(settings, d["run_id"])
    assert now["review_coverage"]["reason"] == "stale" and now["research_ready"] is False


def test_stale_review_cannot_promote_assets(settings, source_file, monkeypatch):
    d = setup(settings, source_file, monkeypatch, "T08e?")
    fake_writes(monkeypatch, review_files(ledger_for(ASSET_OK)))
    research.research_review(settings, d["run_id"])
    monkeypatch.setattr(brief, "rubric_sha", lambda: "changed-rubric")
    assert assessment.assess(settings, d["run_id"])["asset_checks"]["pass"] is False


@pytest.mark.usefixtures("frozen_pandoc")
def test_status_uses_current_assessment(settings, source_file, monkeypatch, capsys):
    from mrmaliang.cli import main
    d = setup(settings, source_file, monkeypatch, "T08f?")
    fake_writes(monkeypatch, review_files(ledger_for(ASSET_OK)))
    research.research_review(settings, d["run_id"])
    assert main(["status", d["run_id"]]) == 0
    assert "research_ready=True" in capsys.readouterr().out
