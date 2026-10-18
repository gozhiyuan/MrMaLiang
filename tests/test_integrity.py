"""F06: corrupted stored inputs can never keep positive readiness or a reused positive package."""
import json
import os
from pathlib import Path

import pytest

from malaclaw import artifacts
from mrmaliang import app, assessment, package, research, tools
from mrmaliang.provenance import attest
from mrmaliang.sources import RepoSpec, load_bundle, prepare_bundle
from conftest import GOOD_DRAFT, fake_writes, make_repo
from test_app_research import FULL, review_files


def writable(p: Path):
    os.chmod(p, 0o644)
    return p


@pytest.fixture
def ready(settings, source_file, monkeypatch):
    fake_writes(monkeypatch, GOOD_DRAFT)
    d = app.draft(settings, "F06?", [source_file])
    meta = json.loads((d["export"] / "export.json").read_text())
    b = load_bundle(Path(meta["bundle_dir"]))
    attest(settings.home, "source", "src01", "t", b.entries[0].sha256)
    fake_writes(monkeypatch, review_files(FULL))
    rd = research.research_review(settings, d["run_id"])["readiness"]
    assert rd["research_ready"] is True
    return d, meta, b, rd


def test_changed_extracted_text_invalidates_readiness(settings, ready):
    d, meta, b, before = ready
    p = writable(b.text_path("src01"))
    p.write_text(p.read_text().replace("4 ms", "400 ms"))
    after = assessment.assess(settings, d["run_id"])
    assert after["research_ready"] is False and after["assessment_id"] != before["assessment_id"]
    assert any("src01" in x or "text/src01.txt" in x for x in after["integrity"])


def test_corrupted_manuscript_artifact_invalidates_readiness(settings, ready):
    d, meta, b, before = ready
    p = writable(artifacts.artifact_path(settings.home, meta["artifact_sha"]) / "manuscript.md")
    p.write_text(p.read_text() + "\nInjected claim.\n")
    after = assessment.assess(settings, d["run_id"])
    assert after["research_ready"] is False and after["integrity"]


def test_positive_package_not_reused_after_corruption(settings, ready, monkeypatch, pandoc):
    d, meta, b, before = ready
    tools.doctor(settings.home, pandoc_path=pandoc)
    calls = []
    monkeypatch.setattr(package, "_render_format", lambda *a: (calls.append(a[2]), "ok")[1])
    first = package.build(settings, d["run_id"])
    p = writable(b.text_path("src01"))
    p.write_text(p.read_text() + "tampered\n")
    second = package.build(settings, d["run_id"])
    assert second["ok"] is False and not second.get("reused")
    assert any("integrity" in x for x in second["problems"])


def test_unchanged_inputs_reuse_and_external_original_edit_is_fine(settings, ready, source_file):
    d, meta, b, before = ready
    assert assessment.assess(settings, d["run_id"])["assessment_id"] == before["assessment_id"]
    source_file.write_text("completely different original text\n")  # the bundle is a snapshot
    again = assessment.assess(settings, d["run_id"])
    assert again["research_ready"] is True and again["assessment_id"] == before["assessment_id"]


def test_repo_snapshot_corruption_detected(tmp_path):
    root, commit = make_repo(tmp_path / "repo")
    b = prepare_bundle([], tmp_path / "b", repo=RepoSpec(str(root), commit))
    assert b.verify() == []
    sha = b.sha()
    (tmp_path / "b" / "repo" / "src" / "model.py").write_text("changed\n")
    assert any("repo/src/model.py" in p for p in b.verify())
    assert load_bundle(tmp_path / "b").sha() == sha  # identity is the recorded manifest, verification is separate
