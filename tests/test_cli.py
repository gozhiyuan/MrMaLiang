import json

from mrmaliang import calibrate, review
from mrmaliang.cli import main
from conftest import FAKE_CLAUDE, GOOD_DRAFT, fake_writes


def test_calibrate_agreement():
    led = review.Ledger(context_sha="c", accepted={
        "cite:1": [review.Row("a:1", "a:f1", "cite:1", {"verdict": "supported"})],
        "cite:2": [review.Row("a:2", "a:f2", "cite:2", {"verdict": "supported"})],
        "classify:s:1": [review.Row("a:3", "a:f3", "classify:s:1", {"classification": "interpretation"})]})
    human = [{"obligation": "cite:1", "verdict": "supported"}, {"obligation": "cite:2", "verdict": "contradicted"},
             {"obligation": "classify:s:1", "classification": "interpretation"},
             {"obligation": "cite:3", "verdict": "supported"}]
    r = calibrate.report(human, led)
    assert r["cite"]["n"] == 3 and r["cite"]["agree"] == 1 and r["cite"]["unassessed_by_model"] == 1
    assert r["cite"]["confusion"]["contradicted"]["supported"] == 1
    assert r["classify"]["rate"] == 1.0


def _env(monkeypatch, settings):
    monkeypatch.setenv("MALIANG_CLAUDE", FAKE_CLAUDE)


def test_cli_draft_with_fake(settings, source_file, monkeypatch, capsys):
    _env(monkeypatch, settings)
    fake_writes(monkeypatch, GOOD_DRAFT)
    assert main(["draft", "How fast?", "--sources", str(source_file)]) == 0
    out = capsys.readouterr().out
    assert "completed" in out and "manuscript.md" in out
    run_id = out.split()[0]
    assert main(["status", run_id]) == 0
    assert "v1" in capsys.readouterr().out
    assert main(["status"]) == 0
    assert run_id in capsys.readouterr().out


def test_cli_refuses_empty_sources(settings, tmp_path, monkeypatch, capsys):
    _env(monkeypatch, settings)
    e = tmp_path / "e.md"
    e.write_text("")
    assert main(["draft", "Q", "--sources", str(e)]) == 3
    assert "e.md" in capsys.readouterr().err


def test_cli_attest(settings, monkeypatch, capsys):
    assert main(["attest", "data", "fig:x", "--by", "me", "--sha", "abc"]) == 0
    from mrmaliang.provenance import attestations
    assert attestations(settings.home)["data:fig:x"][0]["by"] == "me"


def test_cli_doctor(settings, pandoc, capsys):
    assert main(["doctor", "--pandoc", pandoc]) == 0
    assert "pandoc" in capsys.readouterr().out
