"""T12: public command journeys through the CLI entry point."""
import json
import time

import pytest

from malaclaw import jobs
from malaclaw.store import Store
from mrmaliang.cli import main
from conftest import FAKE_CLAUDE, GOOD_DRAFT, fake_writes, make_repo
from test_app_research import FULL, review_files


@pytest.fixture(autouse=True)
def _cli_env(settings, monkeypatch):
    monkeypatch.setenv("MALIANG_CLAUDE", FAKE_CLAUDE)


def run_id_of(out):
    return out.split()[0]


def test_literature_draft_paths(settings, source_file, monkeypatch, capsys):
    fake_writes(monkeypatch, GOOD_DRAFT)
    assert main(["draft", "Q lit?", "--sources", str(source_file)]) == 0
    out = capsys.readouterr().out
    assert "manuscript (complete)" in out and "report:" in out and "sources:" in out


def test_repository_draft(settings, tmp_path, monkeypatch, capsys):
    root, commit = make_repo(tmp_path / "repo")
    files = {**GOOD_DRAFT, "out/manuscript.md": "# Code {#sec:c}\n\nThe function doubles x [@repo, src/model.py:1-2].\n"}
    fake_writes(monkeypatch, files)
    assert main(["draft", "What does f do?", "--repo", f"{root}@{commit}:src", "--type", "codebase-paper"]) == 0
    assert "manuscript (complete)" in capsys.readouterr().out


def test_missing_and_unsupported_inputs_fail_before_dispatch(settings, tmp_path, capsys):
    assert main(["draft", "Q?", "--sources", str(tmp_path / "nope.md")]) == 3
    err = capsys.readouterr().err
    assert "nope.md" in err and "not found" in err
    assert Store(settings.home).list_runs() == []
    root, _ = make_repo(tmp_path / "repo")
    assert main(["draft", "Q?", "--repo", f"{root}@deadbeef"]) == 3
    assert "deadbeef" in capsys.readouterr().err


def test_no_wait_then_export(settings, source_file, monkeypatch, capsys):
    fake_writes(monkeypatch, GOOD_DRAFT)
    assert main(["draft", "Q nowait?", "--sources", str(source_file), "--no-wait"]) == 0
    rid = run_id_of(capsys.readouterr().out)
    jobs.wait_run(Store(settings.home), rid, timeout=60)
    assert main(["export", rid]) == 0
    exported = capsys.readouterr().out.strip()
    assert exported.endswith("/v1") and (__import__("pathlib").Path(exported) / "manuscript.md").exists()
    assert main(["status", rid]) == 0
    assert "v1" in capsys.readouterr().out


def test_queued_then_resumed(settings, source_file, monkeypatch, capsys):
    from helpers_journeys import occupy_slot
    monkeypatch.setenv("MALACLAW_MAX_WORKERS", "1")
    release = occupy_slot(settings.home)
    fake_writes(monkeypatch, GOOD_DRAFT)
    assert main(["draft", "Q queued?", "--sources", str(source_file)]) == 3
    out = capsys.readouterr().out
    rid = run_id_of(out)
    assert "queued" in out and f"maliang resume {rid}" in out
    release()
    assert main(["resume", rid]) == 0
    assert "manuscript (complete)" in capsys.readouterr().out


def test_interrupted_research_mode_keeps_its_intent(settings, source_file, monkeypatch, capsys):
    monkeypatch.setenv("FAKE_CLAUDE_SCENARIO", "quota")
    fake_writes(monkeypatch, GOOD_DRAFT)
    assert main(["draft", "Q mode?", "--sources", str(source_file), "--mode", "research",
                 "--review-tokens", "50000"]) == 0  # partial draft delivered
    out = capsys.readouterr().out
    rid = run_id_of(out)
    assert "pending stages: research-review" in out
    monkeypatch.delenv("FAKE_CLAUDE_SCENARIO")
    assert main(["resume", rid]) == 0
    out = capsys.readouterr().out
    assert "manuscript (complete)" in out and f"maliang continue {rid}" in out  # no silent spending
    fake_writes(monkeypatch, review_files(FULL))
    assert main(["continue", rid]) in (0, 3)
    out = capsys.readouterr().out
    assert "research review" in out
    assert main(["status", rid]) == 0
    assert "pending stages: none" in capsys.readouterr().out


def test_rejected_revision_exposes_candidate(settings, source_file, monkeypatch, capsys):
    fake_writes(monkeypatch, GOOD_DRAFT)
    main(["draft", "Q rev?", "--sources", str(source_file)])
    rid = run_id_of(capsys.readouterr().out)
    fake_writes(monkeypatch, {"out/manuscript.md": "# X\n\nchanged [@src01].\n"})  # no changes.md
    assert main(["revise", rid, "--request", "x"]) == 4
    out = capsys.readouterr().out
    assert "rejected candidate:" in out and "current version unchanged: v1" in out


def test_review_failure_status_is_truthful(settings, source_file, monkeypatch, capsys):
    fake_writes(monkeypatch, GOOD_DRAFT)
    main(["draft", "Q revfail?", "--sources", str(source_file)])
    rid = run_id_of(capsys.readouterr().out)
    monkeypatch.setenv("FAKE_CLAUDE_SCENARIO", "auth")
    assert main(["review", rid]) == 4
    assert main(["research-review", rid]) == 4
    capsys.readouterr()
    assert main(["status", rid]) == 0
    out = capsys.readouterr().out
    assert "editorial failed" in out and "research failed" in out and "v1" in out


def test_attest_validates_targets(settings, source_file, monkeypatch, capsys):
    fake_writes(monkeypatch, GOOD_DRAFT)
    main(["draft", "Q att?", "--sources", str(source_file)])
    rid = run_id_of(capsys.readouterr().out)
    assert main(["attest", "source", "src99", "--run", rid, "--by", "me"]) == 2
    assert main(["attest", "data", "tbl:none", "--run", rid, "--by", "me"]) == 2
    assert main(["attest", "source", "src01", "--by", "me"]) == 2  # needs --run
    assert main(["attest", "source", "src01", "--run", rid, "--by", "me"]) == 0


def test_partial_review_becomes_stale_after_revision(settings, source_file, monkeypatch):
    from mrmaliang import app, research
    from test_app_research import drafted
    d = drafted(settings, source_file, monkeypatch, "Q stale partial?")
    fake_writes(monkeypatch, review_files(FULL[:2]))
    assert research.research_review(settings, d["run_id"])["status"] == "partial"
    fake_writes(monkeypatch, {**GOOD_DRAFT, "out/manuscript.md": GOOD_DRAFT["out/manuscript.md"].replace("fast", "quick"),
                              "out/changes.md": "-"})
    assert app.revise(settings, d["run_id"], "x")["status"] == "completed"
    assert {r["status"] for r in app.reviews_for(settings, d["run_id"], "research")} == {"stale"}
