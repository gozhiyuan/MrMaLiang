import json

import pytest

from malaclaw import jobs
from malaclaw.store import Store
from mrmaliang import app, export
from mrmaliang.sources import PreparationError
from conftest import GOOD_DRAFT, fake_writes


def test_draft_end_to_end_complete(settings, source_file, monkeypatch):
    fake_writes(monkeypatch, GOOD_DRAFT)
    r = app.draft(settings, "How fast is model A?", [source_file])
    assert r["status"] == "completed" and r["manuscript"] == "complete", r
    v = r["export"]
    md = (v / "manuscript.md").read_text()
    assert "Latency was 4 ms" in md and "[Section 1](#sec-intro)" in md
    assert json.loads((v / "export.json").read_text())["label"] == "draft"


def test_draft_reuses_identical_run(settings, source_file, monkeypatch):
    fake_writes(monkeypatch, GOOD_DRAFT)
    a = app.draft(settings, "Q?", [source_file])
    b = app.draft(settings, "Q?", [source_file])
    assert a["run_id"] == b["run_id"] and b["export"] == a["export"]
    st = jobs.status(Store(settings.home), settings.home, a["run_id"])
    assert st["usage"]["invocations"]["value"] == 1


def test_draft_partial_when_bad_citation(settings, source_file, monkeypatch):
    bad = dict(GOOD_DRAFT)
    bad["out/manuscript.md"] = "# A\n\nClaim [@ghost].\n"
    fake_writes(monkeypatch, bad)
    r = app.draft(settings, "Q2?", [source_file])
    assert r["status"] == "completed" and r["manuscript"] == "partial"
    assert "@ghost" in (r["export"] / "delivery-report.md").read_text()
    assert "> Partial" in (r["export"] / "manuscript.md").read_text()


def test_draft_empty_sources_refused_before_model(settings, tmp_path):
    empty = tmp_path / "e.md"
    empty.write_text("")
    with pytest.raises(PreparationError):
        app.draft(settings, "Q?", [empty])
    assert Store(settings.home).list_runs() == []


def test_invalid_output_exported_as_explicit_partial(settings, source_file, monkeypatch):
    fake_writes(monkeypatch, {"out/manuscript.md": "# A\n\nText [@src01].\n"})  # no completion.json
    r = app.draft(settings, "Q3?", [source_file])
    assert (r["status"], r["reason"]) == ("failed", "invalid_output")
    assert "completion.json" in " ".join(r["problems"])
    assert r["export"] is not None and r["manuscript"] == "partial"


def test_review_available_and_failure_keeps_draft(settings, source_file, monkeypatch):
    fake_writes(monkeypatch, GOOD_DRAFT)
    d = app.draft(settings, "Q4?", [source_file])
    monkeypatch.setenv("FAKE_CLAUDE_SCENARIO", "auth")
    rv = app.review(settings, d["run_id"])
    assert rv["status"] == "failed"
    assert export.current_version(settings.home, d["run_id"]) == d["export"]
    monkeypatch.delenv("FAKE_CLAUDE_SCENARIO")
    fake_writes(monkeypatch, {"out/review.md": "# Review\n\nMajor: none."})
    rv = app.review(settings, d["run_id"])
    assert rv["status"] == "available" and "Major" in rv["path"].read_text()


def test_revise_rejected_keeps_original(settings, source_file, monkeypatch):
    fake_writes(monkeypatch, GOOD_DRAFT)
    d = app.draft(settings, "Q5?", [source_file])
    fake_writes(monkeypatch, {"out/manuscript.md": "# Rewritten\n\nText [@src01].\n"})  # no changes.md
    r = app.revise(settings, d["run_id"], "Shorten it.")
    assert r["status"] == "failed" and r["export"] is None
    assert export.current_version(settings.home, d["run_id"]) == d["export"]


def test_revise_creates_new_version_and_marks_review_stale(settings, source_file, monkeypatch):
    fake_writes(monkeypatch, GOOD_DRAFT)
    d = app.draft(settings, "Q6?", [source_file])
    fake_writes(monkeypatch, {"out/review.md": "# Review\n\nOk."})
    rv = app.review(settings, d["run_id"])
    revised = dict(GOOD_DRAFT)
    revised["out/manuscript.md"] = GOOD_DRAFT["out/manuscript.md"].replace("fast", "quite fast")
    revised["out/changes.md"] = "- softened wording"
    fake_writes(monkeypatch, revised)
    r = app.revise(settings, d["run_id"], "Soften.", use_review=True)
    assert r["status"] == "completed" and r["export"].name == "v2", r
    assert "quite fast" in (r["export"] / "manuscript.md").read_text()
    assert (d["export"] / "manuscript.md").exists()
    assert app.reviews_for(settings, d["run_id"])[0]["status"] == "stale"


def test_quota_interrupt_then_resume_exports(settings, source_file, monkeypatch):
    monkeypatch.setenv("FAKE_CLAUDE_SCENARIO", "quota")
    r = app.draft(settings, "Q7?", [source_file])
    assert (r["status"], r["reason"]) == ("blocked", "provider_quota")
    assert r["export"] is not None and r["manuscript"] == "partial"  # partial draft still delivered
    monkeypatch.delenv("FAKE_CLAUDE_SCENARIO")
    fake_writes(monkeypatch, GOOD_DRAFT)
    r2 = app.resume(settings, r["run_id"])
    assert r2["status"] == "completed" and r2["export"].name == "v2"
    st = jobs.status(Store(settings.home), settings.home, r["run_id"])
    assert st["usage"]["invocations"]["value"] == 2
