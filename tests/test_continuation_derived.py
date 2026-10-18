"""T07: support obligations derived in an earlier review invocation are accepted in a continuation."""
import json

from mrmaliang import export, review
from mrmaliang.cli import main
from conftest import FAKE_CLAUDE, fake_writes
from test_app_research import FULL, drafted, review_files


def test_public_continue_accepts_derived_support(settings, source_file, monkeypatch, capsys):
    monkeypatch.setenv("MALIANG_CLAUDE", FAKE_CLAUDE)
    d = drafted(settings, source_file, monkeypatch, "T07?")
    first = [r for r in FULL] + []
    first[1] = {"finding_id": "c2", "obligation": "classify:s:2", "classification": "factual_claim"}
    fake_writes(monkeypatch, review_files(first))
    assert main(["research-review", d["run_id"]]) == 3  # partial coverage is not success
    out = capsys.readouterr().out
    assert "partial" in out and "remaining obligations: 1" in out
    fake_writes(monkeypatch, review_files([{
        "finding_id": "s2", "obligation": "support:s:2", "verdict": "supported", "severity": "none",
        "evidence": [{"source_key": "src01", "locator": "ll. 3"}], "explanation": "fast relative to B"}]))
    assert main(["research-review", d["run_id"], "--continue"]) == 0
    out = capsys.readouterr().out
    assert "research review available" in out and "remaining obligations: 0" in out
    v = export.current_version(settings.home, d["run_id"])
    led = review.ledger_from_json(json.loads((v / "review" / "ledger-merged.json").read_text()))
    assert led.state("support:s:2") == "ok" and led.state("classify:s:2") == "ok"
    obligations = json.loads((v / "review" / "coverage.json").read_text())
    assert obligations["partial"] is False


def test_continuation_inputs_list_derived_obligations(settings, source_file, monkeypatch):
    from mrmaliang import research

    d = drafted(settings, source_file, monkeypatch, "T07b?")
    first = list(FULL)
    first[1] = {"finding_id": "c2", "obligation": "classify:s:2", "classification": "factual_claim"}
    fake_writes(monkeypatch, review_files(first))
    research.research_review(settings, d["run_id"])
    fake_writes(monkeypatch, review_files([]))
    r = research.research_review(settings, d["run_id"], cont=True)
    inputs = settings.home.attempts / r["attempt_id"] / "review-input" / "obligations.json"
    assert "support:s:2" in json.loads(inputs.read_text())


def test_conflicting_classification_keeps_obligations_open(tmp_path):
    from mrmaliang.items import inventory
    from mrmaliang.sources import prepare_bundle

    src = tmp_path / "s.md"
    src.write_text("# R\n\nLatency 4 ms.\n")
    b = prepare_bundle([src], tmp_path / "b")
    it = inventory("# A\n\nLatency improved.\n")
    base = review.base_obligations(it, tmp_path)
    p = tmp_path / "l.jsonl"
    p.write_text(json.dumps({"finding_id": "a", "obligation": "classify:s:1", "classification": "factual_claim"}) + "\n"
                 + json.dumps({"finding_id": "b", "obligation": "classify:s:1", "classification": "non_claim"}) + "\n")
    led = review.parse_ledger(p, "x", "ctx", set(base), it, b)
    allowed = review.derived_obligations(base, led)
    cov = review.coverage(allowed, led)
    assert "classify:s:1" in cov["remaining"] and cov["partial"]
