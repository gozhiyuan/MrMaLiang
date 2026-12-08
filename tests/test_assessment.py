"""T08: readiness is recomputed from current dependencies; valid asset review promotes uncheckable data."""
import errno
import json
from pathlib import Path
from shlex import quote

import pytest

from malaclaw import jobs
from malaclaw.store import Store
from mrmaliang import app, assessment, bounded, brief, checks, package, research, tools
from mrmaliang.provenance import attest
from mrmaliang.sources import load_bundle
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


@pytest.mark.usefixtures("frozen_pandoc")
def test_host_mismatch_stays_blocking(settings, source_file, monkeypatch):
    d = setup(settings, source_file, monkeypatch, "T08b?", rows="part,n\nA,99\n", locator="ll. 3")
    fake_writes(monkeypatch, review_files(ledger_for(ASSET_OK)))
    research.research_review(settings, d["run_id"])
    attest(settings.home, "data", "tbl:t", "me", "anything")
    now = assessment.assess(settings, d["run_id"])
    assert now["asset_checks"]["pass"] is False and now["research_ready"] is False
    assert now["asset_checks"]["status"] == "fail" and now["asset_checks"]["items"] == ["tbl:t"]
    assert now["data_status"]["tbl:t"] == "mismatch"
    table = checks.load_checks(Path(now["checks_dir"]))["tables"].failures()["tbl:t"]
    assert "99 not found" in table["message"]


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


def _script(path: Path, body: str) -> None:
    if path.is_symlink() or path.exists():
        path.unlink()
    path.write_text("#!/bin/sh\n" + body + "\n")
    path.chmod(0o755)


# Each breaker runs after a green, cached assessment.
PANDOC_BREAKERS = {
    "missing_binary": lambda wrapper, target, record, mp: wrapper.unlink(),
    "not_executable": lambda wrapper, target, record, mp: wrapper.chmod(0o644),
    "wrapper_target_removed": lambda wrapper, target, record, mp: target.unlink(),
    "wrapper_to_non_pandoc": lambda wrapper, target, record, mp: _script(target, "echo 'imposter 1.0'"),
    "probe_hangs": lambda wrapper, target, record, mp: (mp.setattr(tools, "PROBE_TIMEOUT", 0.5),
                                                        _script(target, "exec sleep 30")),
}
RECORD_BREAKERS = {
    "unreadable_record": (lambda wrapper, target, record, mp: record.chmod(0o000), "Permission denied"),
    "missing_record": (lambda wrapper, target, record, mp: record.unlink(), "No such file"),
    "malformed_record": (lambda wrapper, target, record, mp: record.write_text("{"), "Expecting property name"),
    "invalid_pandoc_record": (lambda wrapper, target, record, mp: record.write_text('{"pandoc": []}'),
                              "Invalid Pandoc entry"),
}


@pytest.mark.parametrize("breaker", sorted(PANDOC_BREAKERS.keys() | RECORD_BREAKERS.keys()))
def test_unusable_pandoc_blocks_cached_and_fresh_assessment(settings, source_file, monkeypatch, tmp_path, pandoc,
                                                            breaker):
    target = tmp_path / "pandoc-target"
    target.symlink_to(pandoc)
    wrapper = tmp_path / "frozen-pandoc"
    command = f'exec {quote(str(target))} "$@"'
    _script(wrapper, command)
    tools.doctor(settings.home, str(wrapper))
    record = settings.home.tools_path
    record_bytes = record.read_bytes()
    d = drafted(settings, source_file, monkeypatch, f"Pandoc {breaker}?")
    fake_writes(monkeypatch, review_files(FULL))
    before = research.research_review(settings, d["run_id"])["readiness"]
    assert before["research_ready"] is True
    cache = assessment.version_dir(settings, d["run_id"], None) / "assessments" / \
        f"{before['assessment_id'][:24]}.json"
    cache_bytes = cache.read_bytes()
    cache_entries = set(cache.parent.glob("*.json"))
    ready_report = Path(before["checks_dir"]) / "content.json"
    report_bytes = ready_report.read_bytes()

    def assert_blocked(rd):
        assert rd["asset_checks"]["status"] == "blocked" and not rd["research_ready"]
        assert rd["checks_dir"] != before["checks_dir"]
        content = checks.load_checks(Path(rd["checks_dir"]))["content"]
        assert content.exit_code() == 3 and content.failures() == {}
        message = content.blockers()["markdown"]["message"]
        if breaker in RECORD_BREAKERS:
            assert str(record) in message and RECORD_BREAKERS[breaker][1] in message
        else:
            assert str(wrapper) in message

    record_reads = 0
    real_open = Path.open

    def track_record_reads(path, mode="r", *args, **kwargs):
        nonlocal record_reads
        if path == record and mode.startswith("r"):
            record_reads += 1
            # The fixture also needs to deny reads when pytest runs as root.
            if breaker == "unreadable_record":
                raise PermissionError(errno.EACCES, "Permission denied", record)
        return real_open(path, mode, *args, **kwargs)

    with monkeypatch.context() as broken:
        if breaker in RECORD_BREAKERS:
            RECORD_BREAKERS[breaker][0](wrapper, target, record, broken)
        else:
            PANDOC_BREAKERS[breaker](wrapper, target, record, broken)
        broken.setattr(Path, "open", track_record_reads)
        cached = assessment.assess(settings, d["run_id"])
        assert record_reads == 1
        if breaker in PANDOC_BREAKERS:
            assert cached["assessment_id"] == before["assessment_id"]
        assert_blocked(cached)
        assert cache.read_bytes() == cache_bytes
        assert ready_report.read_bytes() == report_bytes
        assert set(cache.parent.glob("*.json")) == cache_entries

        saved = cache.rename(cache.with_suffix(".saved"))
        assert_blocked(assessment.assess(settings, d["run_id"]))
        assert record_reads == 2
        assert set(cache.parent.glob("*.json")) == cache_entries - {cache}
        saved.rename(cache)

        if breaker in RECORD_BREAKERS:
            result = package.build(settings, d["run_id"])
            assert not result["ok"] and not result["reused"]
            assert_blocked(result["readiness"])
            assert record_reads == 3

        out = tmp_path / "eq" / "out"
        out.mkdir(parents=True)
        (out / "manuscript.md").write_text("# A\n\n$$ 1 + 1 = 2 $$ {#eq:e}\n")
        eqs = checks.run_checks(out, load_bundle(Path(json.loads(
            (assessment.version_dir(settings, d["run_id"], None) / "export.json").read_text())["bundle_dir"])),
            tools.probe_pandoc(settings.home), dest=tmp_path / "eq" / "checks")["equations"]
        assert eqs.items["eq:e"]["status"] == "blocked" and eqs.exit_code() == 3

    if record.exists():
        record.chmod(0o600)
    record.write_bytes(record_bytes)
    target.unlink(missing_ok=True)
    target.symlink_to(pandoc)
    _script(wrapper, command)
    restored = assessment.assess(settings, d["run_id"])
    assert restored == before
    assert ready_report.read_bytes() == report_bytes
    assert checks.load_checks(ready_report.parent)["content"].exit_code() == 0


@pytest.mark.usefixtures("frozen_pandoc")
def test_pandoc_launch_failure_blocks_reassessment_and_can_recover(settings, source_file, monkeypatch):
    d = drafted(settings, source_file, monkeypatch, "Pandoc launch failure?")
    fake_writes(monkeypatch, review_files(FULL))

    def fail_launch(*args, **kwargs):
        raise PermissionError("test launch failure")

    with monkeypatch.context() as broken:
        broken.setattr(bounded, "run", fail_launch)
        after = research.research_review(settings, d["run_id"])["readiness"]
        assert after["asset_checks"]["status"] == "blocked" and not after["research_ready"]
        content = checks.load_checks(Path(after["checks_dir"]))["content"]
        assert content.exit_code() == 3
        assert "test launch failure" in content.blockers()["markdown"]["message"]

    assert assessment.assess(settings, d["run_id"])["research_ready"] is True


def test_rubric_change_makes_review_stale(settings, source_file, monkeypatch):
    d = setup(settings, source_file, monkeypatch, "T08d?")
    fake_writes(monkeypatch, review_files(ledger_for(ASSET_OK)))
    research.research_review(settings, d["run_id"])
    monkeypatch.setattr(brief, "rubric_sha", lambda: "changed-rubric")
    now = assessment.assess(settings, d["run_id"])
    assert now["review_coverage"]["reason"] == "stale" and now["research_ready"] is False


@pytest.mark.usefixtures("frozen_pandoc")
def test_stale_review_cannot_promote_assets(settings, source_file, monkeypatch):
    d = setup(settings, source_file, monkeypatch, "T08e?")
    fake_writes(monkeypatch, review_files(ledger_for(ASSET_OK)))
    current = research.research_review(settings, d["run_id"])["readiness"]
    assert current["asset_checks"]["pass"] is True and current["data_status"]["tbl:t"] == "review_checked"
    monkeypatch.setattr(brief, "rubric_sha", lambda: "changed-rubric")
    stale = assessment.assess(settings, d["run_id"])
    assert stale["asset_checks"]["pass"] is False and stale["asset_checks"]["items"] == ["tbl:t"]
    assert stale["data_status"]["tbl:t"] == "declared" and stale["review_coverage"]["reason"] == "stale"


@pytest.mark.usefixtures("frozen_pandoc")
def test_status_uses_current_assessment(settings, source_file, monkeypatch, capsys):
    from mrmaliang.cli import main
    d = setup(settings, source_file, monkeypatch, "T08f?")
    fake_writes(monkeypatch, review_files(ledger_for(ASSET_OK)))
    research.research_review(settings, d["run_id"])
    assert main(["status", d["run_id"]]) == 0
    assert "research_ready=True" in capsys.readouterr().out
