"""The offline skill rehearsal: fake author and reviewer, only the mrmaliang CLI, MalaClaw shadowed."""
from __future__ import annotations

import importlib.util
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "offline_skill_rehearsal.py"
CLI = Path(sys.executable).parent / "mrmaliang"


def _module():
    spec = importlib.util.spec_from_file_location("offline_skill_rehearsal", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _statuses(steps, label):
    return [(s["verb"], s["status"]) for s in steps if s.get("label") == label and "verb" in s]


@pytest.fixture(scope="module")
def transcript(tmp_path_factory):
    if shutil.which("pandoc") is None:  # CI has Pandoc and fails on any skip
        pytest.skip("pandoc not available")
    if not CLI.is_file():
        pytest.fail(f"no mrmaliang executable next to {sys.executable}")
    out = tmp_path_factory.mktemp("rehearsal")
    env = {k: v for k, v in os.environ.items() if k != "MRMALIANG_HOME"}
    proc = subprocess.run([sys.executable, "-I", str(SCRIPT), "--cli", str(CLI), "--block-malaclaw",
                           "--work", str(out / "work"), "--transcript", str(out / "transcript.json")],
                          capture_output=True, text=True, timeout=600, env=env)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "rehearsal: ok" in proc.stdout
    return json.loads((out / "transcript.json").read_text())


def test_seeded_bad_draft_fails_and_passes_after_revise(transcript):
    steps = transcript["steps"]
    assert transcript["mismatches"] == [] and transcript["exit"] == 0
    assert ("mrmaliang.validate-manuscript", "fail") in _statuses(steps, "draft")
    draft_error = next(s for s in steps if s.get("label") == "draft" and s.get("status") == "fail")["errors"]
    assert any("ll. 40" in e and "out of range" in e for e in draft_error)
    assert _statuses(steps, "review-1")[-1] == ("mrmaliang.validate-claims", "fail")
    assert ("mrmaliang.validate-manuscript", "pass") in _statuses(steps, "revise")
    assert _statuses(steps, "review-2")[-1] == ("mrmaliang.validate-claims", "pass")


def test_readiness_needs_a_person_to_attest_sources(transcript):
    readiness = _statuses(transcript["steps"], "readiness")
    assert readiness[-2:] == [("mrmaliang.validate-readiness", "fail"), ("mrmaliang.validate-readiness", "pass")]


def test_producers_are_never_counted_as_gates(transcript):
    render = next(s for s in transcript["steps"] if s.get("verb") == "mrmaliang.render")
    assert render["gate"] is False and render["status"] == "pass" and render["delivery"] in {"complete", "partial"}
    assert not any(s.get("verb") == "mrmaliang.package" for s in transcript["steps"])
    assert "mrmaliang.render" not in transcript["summary"]["pass"]


def test_missing_tool_is_blocked_not_failed(transcript):
    blocked = _statuses(transcript["steps"], "blocked")
    assert blocked == [("mrmaliang.validate-manuscript", "blocked")]
    step = next(s for s in transcript["steps"] if s.get("label") == "blocked" and "verb" in s)
    assert step["exit"] == 3 and any(e.startswith("env.pandoc") for e in step["errors"])


def test_shadow_hides_malaclaw_from_the_cli_interpreter(tmp_path):
    module = _module()
    shadow = tmp_path / "malaclaw"
    shadow.mkdir()
    (shadow / "__init__.py").write_text(module.SHADOW)
    env = {**os.environ, "PYTHONPATH": str(tmp_path)}
    assert module._malaclaw_state(CLI, env) is None
    plain = {k: v for k, v in os.environ.items() if k != "PYTHONPATH"}
    installed = subprocess.run([sys.executable, "-c", "import malaclaw"], env=plain, capture_output=True).returncode == 0
    assert (module._malaclaw_state(CLI, plain) is None) is (not installed)


def test_refuses_to_run_without_shadow_when_malaclaw_is_importable(tmp_path):
    plain = {k: v for k, v in os.environ.items() if k != "PYTHONPATH"}
    if subprocess.run([sys.executable, "-c", "import malaclaw"], env=plain, capture_output=True).returncode != 0:
        assert _module()._malaclaw_state(CLI, plain) is None  # absent here: the guard has nothing to refuse
        return
    proc = subprocess.run([sys.executable, "-I", str(SCRIPT), "--cli", str(CLI), "--work", str(tmp_path / "w")],
                          capture_output=True, text=True, timeout=120, env=plain)
    assert proc.returncode == 2 and "MalaClaw is importable" in proc.stdout


def test_never_runs_an_unimplemented_verb(tmp_path):
    module = _module()
    rehearsal = module.Rehearsal(CLI, tmp_path, dict(os.environ))
    with pytest.raises(AssertionError, match="not implemented"):
        rehearsal.run("package", "package", "invalid", project=tmp_path, out_dir=tmp_path / "o",
                      report=tmp_path / "r.json")
