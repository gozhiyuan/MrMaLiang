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


def _installed(env) -> bool:
    """MalaClaw discoverable by this interpreter, found without importing (running) it."""
    probe = "import importlib.util, sys; sys.exit(importlib.util.find_spec('malaclaw') is None)"
    return subprocess.run([sys.executable, "-c", probe], env=env, capture_output=True).returncode == 0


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


def test_digest_bound_attestation_record_changes_readiness(transcript):
    """A digest-matched record in the sandboxed project turns readiness from fail to pass. This proves the record
    affects readiness, not that a person made it: the CLI checks no signature or identity."""
    readiness = _statuses(transcript["steps"], "readiness")
    assert readiness[-2:] == [("mrmaliang.validate-readiness", "fail"), ("mrmaliang.validate-readiness", "pass")]


def test_producers_are_never_counted_as_gates(transcript):
    render = next(s for s in transcript["steps"] if s.get("verb") == "mrmaliang.render")
    assert render["gate"] is False and render["status"] == "pass" and render["delivery"] in {"complete", "partial"}
    assert render["delivery"] == "partial" and "manuscript.html" in render["outputs"]
    assert any(w.startswith("render.pdf: No PDF engine found") for w in render["warnings"])
    assert not any(s.get("verb") == "mrmaliang.package" for s in transcript["steps"])
    summary = transcript["gate_summary"]
    gates = {"mrmaliang.validate-bundle", "mrmaliang.validate-manuscript", "mrmaliang.validate-claims",
             "mrmaliang.validate-assets", "mrmaliang.validate-readiness"}
    assert set(summary["pass"]) == gates and set(summary["fail"]) == gates - {"mrmaliang.validate-bundle",
                                                                             "mrmaliang.validate-assets"}
    assert summary["blocked"] == ["mrmaliang.validate-manuscript"] and summary["invalid"] == summary["error"] == []
    assert all(step["verb"] in gates for step in transcript["gate_steps"])


def test_every_run_reports_into_its_own_fresh_directory(transcript):
    runs = [s for s in transcript["steps"] if "verb" in s]
    reports = [Path(s["report"]) for s in runs if not s["label"].endswith(" promote")]
    assert len({r.parent for r in reports}) == len(reports)
    assert all(r.parent.parent.name == "runs" for r in reports)
    # Promotion reruns the gate with its canonical path as --report: the CLI writes it, nothing is copied.
    promoted = {Path(s["report"]).name: s["status"] for s in runs if s["label"].endswith(" promote")}
    assert promoted == {f"{v}.json": "pass" for v in ("validate-bundle", "validate-manuscript", "validate-claims",
                                                      "validate-assets")}


def test_render_pdf_engine_is_isolated_by_the_tool_record(transcript):
    render = next(s for s in transcript["steps"] if s.get("verb") == "mrmaliang.render")
    assert render["tools"].get("pandoc") and not render["tools"].get("xelatex") and not render["tools"].get("tectonic")


def test_pandoc_wrapper_with_an_env_shebang_still_renders(tmp_path):
    """A Pandoc wrapper that needs `sh` from PATH works: render keeps PATH and isolates only the PDF engine."""
    pandoc = shutil.which("pandoc")
    if pandoc is None:  # CI has Pandoc and fails on any skip
        pytest.skip("pandoc not available")
    wrapper = tmp_path / "wrapper-bin"
    wrapper.mkdir()
    (wrapper / "pandoc").write_text(f'#!/usr/bin/env sh\nexec "{pandoc}" "$@"\n')
    (wrapper / "pandoc").chmod(0o755)
    env = {k: v for k, v in os.environ.items() if k != "MRMALIANG_HOME"}
    env["PATH"] = f"{wrapper}{os.pathsep}{env['PATH']}"
    proc = subprocess.run([sys.executable, "-I", str(SCRIPT), "--cli", str(CLI), "--block-malaclaw",
                           "--work", str(tmp_path / "work")], capture_output=True, text=True, timeout=600, env=env)
    assert proc.returncode == 0 and "rehearsal: ok" in proc.stdout, proc.stdout + proc.stderr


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
    assert module._malaclaw_state(CLI, env, shadow) is None
    plain = {k: v for k, v in os.environ.items() if k != "PYTHONPATH"}
    assert (module._malaclaw_state(CLI, plain) is None) is (not _installed(plain))


def test_probe_finds_malaclaw_without_running_it(tmp_path):
    module = _module()
    planted = tmp_path / "planted" / "malaclaw"
    planted.mkdir(parents=True)
    marker = tmp_path / "executed"
    (planted / "__init__.py").write_text(f"open({str(marker)!r}, 'w').close()\n")
    env = {**os.environ, "PYTHONPATH": str(planted.parent)}
    found = module._malaclaw_state(CLI, env)
    assert found is not None and str(planted) in found
    assert not marker.exists()


def test_refuses_to_run_without_shadow_when_malaclaw_is_importable(tmp_path):
    plain = {k: v for k, v in os.environ.items() if k != "PYTHONPATH"}
    if not _installed(plain):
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


def _promotion_setup(tmp_path):
    """A project whose validate-claims passes, built with the CLI only (needs pypdf, not Pandoc)."""
    module = _module()
    env = {k: v for k, v in os.environ.items() if k != "MRMALIANG_HOME"}
    r = module.Rehearsal(CLI, tmp_path / "work", env)
    sources = tmp_path / "work" / "sources"
    for path in (r.project / "reports", r.runs, sources):
        path.mkdir(parents=True)
    for name in module.SOURCES:
        shutil.copyfile(module.FIXTURES / name, sources / name)
    r.run("setup", "prepare-sources", "pass", sources=sources, out_dir=r.project / "bundle")
    model = module.FakeModel(module.CANNED)
    model.act("author", "revise", r.project)
    model.act("reviewer", "review-2", r.project)
    accepted = r.run("setup", "validate-claims", "pass", **r.gate_paths("validate-claims"))
    assert accepted["status"] == "pass", accepted
    return r, accepted


def test_promotion_reruns_the_gate_at_the_canonical_path(tmp_path):
    r, accepted = _promotion_setup(tmp_path)
    rerun = r.promote(accepted, "validate-claims")
    assert rerun["status"] == "pass" and r.mismatches == []
    canonical = r.project / "reports" / "validate-claims.json"
    assert rerun["report"] == str(canonical) and json.loads(canonical.read_text())["status"] == "pass"


@pytest.mark.parametrize("alias", ["symlink", "hardlink"])
def test_promotion_never_writes_through_an_aliased_canonical_path(tmp_path, alias):
    r, accepted = _promotion_setup(tmp_path)
    ledger = r.project / "claims.jsonl"
    before = ledger.read_bytes()
    canonical = r.project / "reports" / "validate-claims.json"
    if alias == "symlink":
        canonical.symlink_to(ledger)
    else:
        os.link(ledger, canonical)
    rerun = r.promote(accepted, "validate-claims")
    assert rerun["status"] == "error" and rerun["exit"] == 2  # invalid, and no report was written
    assert ledger.read_bytes() == before
    assert canonical.is_symlink() if alias == "symlink" else os.stat(canonical).st_ino == os.stat(ledger).st_ino
    assert any("did not write" in m and "never copied" in m for m in r.mismatches)


def test_promotion_refuses_a_symlinked_reports_directory(tmp_path):
    r, accepted = _promotion_setup(tmp_path)
    elsewhere = tmp_path / "other-project-reports"
    elsewhere.mkdir()
    victim = elsewhere / "validate-claims.json"
    victim.write_text("synthetic report of another project\n")
    reports = r.project / "reports"
    reports.rmdir()
    reports.symlink_to(elsewhere, target_is_directory=True)
    runs_before = len([s for s in r.steps if "verb" in s])
    assert r.promote(accepted, "validate-claims") is None
    assert victim.read_text() == "synthetic report of another project\n"
    assert len([s for s in r.steps if "verb" in s]) == runs_before  # the CLI was never invoked
    assert any("not a plain directory" in m for m in r.mismatches)
