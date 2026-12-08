import json

import pytest

from mrmaliang import app, export, research
from mrmaliang.provenance import attest
from conftest import GOOD_DRAFT, fake_writes

# GOOD_DRAFT inventory: s:1 "Latency was 4 ms [@src01, ll. 3]." (cite:1), s:2 "We interpret this as fast, see @sec:intro."
FULL = [
    {"finding_id": "c1", "obligation": "classify:s:1", "classification": "attributed_finding", "central": True},
    {"finding_id": "c2", "obligation": "classify:s:2", "classification": "interpretation"},
    {"finding_id": "s1", "obligation": "support:s:1", "verdict": "supported", "severity": "none",
     "evidence": [{"source_key": "src01", "locator": "ll. 3"}], "explanation": "matches"},
    {"finding_id": "k1", "obligation": "cite:1", "verdict": "supported", "severity": "none",
     "evidence": [{"source_key": "src01", "locator": "ll. 3"}], "explanation": "matches"},
]
CARD = {"rubric_id": "mrmaliang-rubric", "dimensions": {"reasoning": {"score": 4, "scale": "1-5",
                                                                     "reasons": ["ok"], "finding_ids": ["s1"]}}}


def review_files(rows, card=CARD):
    return {"out/review/ledger.jsonl": "".join(json.dumps(r) + "\n" for r in rows),
            "out/review/scorecard.json": json.dumps(card), "out/review/report.md": "# Report\n\nFine."}


def drafted(settings, source_file, monkeypatch, q):
    fake_writes(monkeypatch, GOOD_DRAFT)
    d = app.draft(settings, q, [source_file])
    from mrmaliang.sources import load_bundle
    meta = json.loads((d["export"] / "export.json").read_text())
    b = load_bundle(__import__("pathlib").Path(meta["bundle_dir"]))
    attest(settings.home, "source", "src01", "tester", b.entries[0].sha256)
    return d


@pytest.mark.usefixtures("frozen_pandoc")
def test_research_mode_full_coverage_ready(settings, source_file, monkeypatch):
    fake_writes(monkeypatch, GOOD_DRAFT)
    d = drafted(settings, source_file, monkeypatch, "R1?")
    fake_writes(monkeypatch, review_files(FULL))
    r = research.research_review(settings, d["run_id"])
    assert r["status"] == "available", r
    assert r["coverage"]["partial"] is False
    assert r["readiness"]["research_ready"] is True, r["readiness"]
    assert r["readiness"]["submission_ready"] is False
    rd = r["review_dir"]
    assert (rd / "readiness.json").exists() and (rd / "coverage.json").exists() and (rd / "report.md").exists()


def test_research_mode_via_draft(settings, source_file, monkeypatch):
    # draft mode=research chains the review; fake writes both draft and review files in each session
    files = {**GOOD_DRAFT, **review_files(FULL)}
    fake_writes(monkeypatch, files)
    r = app.draft(settings, "R1b?", [source_file], mode="research")
    assert r["export"] is not None and r["research"]["status"] in ("available", "partial")


def test_research_partial_then_continue(settings, source_file, monkeypatch):
    d = drafted(settings, source_file, monkeypatch, "R2?")
    fake_writes(monkeypatch, review_files(FULL[:2]))
    r = research.research_review(settings, d["run_id"])
    assert r["status"] == "partial" and set(r["coverage"]["remaining"]) == {"support:s:1", "cite:1"}
    fake_writes(monkeypatch, review_files(FULL[2:]))
    r2 = research.research_review(settings, d["run_id"], cont=True)
    assert r2["status"] == "available" and r2["coverage"]["partial"] is False
    brief = (settings.home.attempts / r2["attempt_id"] / "brief.md").read_text()
    assert "support:s:1" in brief and "classify:s:1" not in brief


def test_research_review_failure_keeps_draft(settings, source_file, monkeypatch):
    d = drafted(settings, source_file, monkeypatch, "R3?")
    monkeypatch.setenv("FAKE_CLAUDE_SCENARIO", "auth")
    r = research.research_review(settings, d["run_id"])
    assert r["status"] == "failed"
    assert export.current_version(settings.home, d["run_id"]) == d["export"]
    assert r["readiness"]["review_coverage"]["pass"] is False


@pytest.mark.usefixtures("frozen_pandoc")
def test_revision_makes_review_stale(settings, source_file, monkeypatch):
    d = drafted(settings, source_file, monkeypatch, "R4?")
    fake_writes(monkeypatch, review_files(FULL))
    assert research.research_review(settings, d["run_id"])["readiness"]["research_ready"]
    # change only the interpretation sentence; the central claim sentence is unchanged
    revised = dict(GOOD_DRAFT)
    revised["out/manuscript.md"] = GOOD_DRAFT["out/manuscript.md"].replace("as fast", "as fast under a new definition")
    revised["out/changes.md"] = "- redefined"
    fake_writes(monkeypatch, revised)
    assert app.revise(settings, d["run_id"], "Redefine.")["status"] == "completed"
    rd = research.current_readiness(settings, d["run_id"])
    assert rd["research_ready"] is False
    assert rd["review_coverage"]["reason"] == "stale"
    assert [x["status"] for x in app.reviews_for(settings, d["run_id"], "research")] == ["stale"]
