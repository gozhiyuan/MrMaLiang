import json

import pytest

from mrmaliang import checks, readiness, review
from mrmaliang.items import inventory
from mrmaliang.provenance import attest
from mrmaliang.sources import prepare_bundle

V = lambda v, sev="none": {"verdict": v, "severity": sev}
C = lambda c, sev="none": {"classification": c, "severity": sev}


@pytest.mark.parametrize("d,central,state,expected", [
    (None, False, "missing", "B"),
    (V("supported"), False, "invalid_row", "B"),
    (V("supported"), False, "conflict", "B"),
    (V("supported"), False, "stale", "B"),
    (C("interpretation"), True, "ok", "P"),
    (C("non_claim"), False, "ok", "P"),
    (C("proposed_work", "critical"), False, "ok", "B"),
    (V("supported"), True, "ok", "P"),
    (V("supported", "minor"), True, "ok", "P"),
    (V("supported", "major"), False, "ok", "B"),
    (V("partly_supported", "minor"), False, "ok", "P"),
    (V("partly_supported", "major"), False, "ok", "B"),
    (V("partly_supported", "minor"), True, "ok", "B"),
    (V("insufficient_evidence", "minor"), False, "ok", "P"),
    (V("insufficient_evidence", "major"), False, "ok", "B"),
    (V("insufficient_evidence"), True, "ok", "B"),
    (V("contradicted"), False, "ok", "B"),
    (V("contradicted"), True, "ok", "B"),
    (V("supported", "critical"), False, "ok", "B"),
])
def test_truth_table(d, central, state, expected):
    assert readiness.outcome(d, central, state) == expected


@pytest.fixture
def world(tmp_path, home, pandoc):
    src = tmp_path / "a.md"
    src.write_text("# R\n\nModel A had latency 4 ms.\n")
    extra = tmp_path / "b.md"
    extra.write_text("# R2\n\nModel A had latency 4 ms in a second run.\n")
    b = prepare_bundle([src, extra], tmp_path / "b")
    out = tmp_path / "out"
    out.mkdir()
    md = "# A\n\nModel A had latency 4 ms [@src01, ll. 3].\n"
    (out / "manuscript.md").write_text(md)
    it = inventory(md)
    res = checks.run_checks(out, b, pandoc, dest=tmp_path / "checks")
    return home, b, out, it, res, tmp_path


def full_ledger(world, verdict="supported", sev="none", central=False, support_key="src01"):
    home, b, out, it, res, tmp = world
    rows = [{"finding_id": "c1", "obligation": "classify:s:1", "classification": "attributed_finding",
             "central": central},
            {"finding_id": "s1", "obligation": "support:s:1", "verdict": verdict, "severity": sev,
             "explanation": "x", "evidence": [{"source_key": support_key, "locator": "ll. 3"}]},
            {"finding_id": "k1", "obligation": "cite:1", "verdict": "supported", "explanation": "x",
             "evidence": [{"source_key": "src01", "locator": "ll. 3"}]}]
    p = tmp / "l.jsonl"
    p.write_text("".join(json.dumps(r) + "\n" for r in rows))
    obs = review.base_obligations(it, out)
    led = review.parse_ledger(p, "a", "ctx", set(obs), it, b)
    return review.derived_obligations(obs, led), led


def compute(world, obs, led, package=None, central=frozenset(), stale=False):
    home, b, out, it, res, tmp = world
    return readiness.compute([], b, it, res, obs, led, set(central), package, home, stale=stale)


def test_research_ready_without_package(world):
    home, b = world[0], world[1]
    attest(home, "source", "src01", "me", b.entries[0].sha256)
    obs, led = full_ledger(world)
    r = compute(world, obs, led)
    assert r["research_ready"] is True, r
    assert r["package_build"] == {"pass": None, "reason": "not_built", "items": []}
    assert r["submission_ready"] is False
    assert r["scores_advisory"] and r["human_review_required"]


def test_submission_requires_package(world):
    home, b = world[0], world[1]
    attest(home, "source", "src01", "me", b.entries[0].sha256)
    obs, led = full_ledger(world)
    assert compute(world, obs, led, package={"ok": True, "problems": []})["submission_ready"] is True
    assert compute(world, obs, led, package={"ok": False, "problems": ["pdf"]})["submission_ready"] is False


def test_declared_identity_blocks_citation_identity(world):
    obs, led = full_ledger(world)
    r = compute(world, obs, led)
    assert r["citation_identity"]["pass"] is False and "src01" in r["citation_identity"]["items"]
    assert r["research_ready"] is False


def test_unverified_support_row_source_blocks_citation_identity(world):
    home, b = world[:2]
    attest(home, "source", "src01", "me", b.entry("src01").sha256)
    obs, led = full_ledger(world, support_key="src02")
    r = compute(world, obs, led)
    assert r["review_coverage"]["pass"] is True
    assert r["citation_identity"]["pass"] is False and r["citation_identity"]["items"] == ["src02"]
    assert r["research_ready"] is False
    attest(home, "source", "src02", "me", b.entry("src02").sha256)
    assert compute(world, obs, led)["research_ready"] is True


def test_central_partly_minor_blocks(world):
    home, b = world[0], world[1]
    attest(home, "source", "src01", "me", b.entries[0].sha256)
    obs, led = full_ledger(world, "partly_supported", "minor", central=True)
    r = compute(world, obs, led, central={"s:1"})
    assert r["review_findings"]["pass"] is False and "support:s:1" in r["review_findings"]["items"]
    assert r["research_ready"] is False


def test_no_review_and_stale(world):
    r = compute(world, None, None)
    assert r["review_coverage"] == {"pass": False, "reason": "not_reviewed", "items": []}
    obs, led = full_ledger(world)
    r = compute(world, obs, led, stale=True)
    assert r["review_coverage"]["reason"] == "stale" and r["review_findings"]["pass"] is False


def test_unaudited_asset_blocks_asset_checks(world):
    home, b, out, it, res, tmp = world
    res["figures"].add("fig:x", False, "data_status=undeclared")
    obs, led = full_ledger(world)
    r = compute(world, obs, led)
    assert r["asset_checks"]["pass"] is False and "fig:x" in r["asset_checks"]["items"]
