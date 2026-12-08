import json

import pytest

from mrmaliang import review
from mrmaliang.items import inventory
from mrmaliang.sources import prepare_bundle

MD = ("# A {#sec:a}\n\nModel A had latency 4 ms [@src01, ll. 3; @src01, ll. 4]. "
      "Transformers are always faster than RNNs. We propose a new benchmark.\n")


@pytest.fixture
def ctx(tmp_path):
    src = tmp_path / "s.md"
    src.write_text("# R\n\nModel A had latency 4 ms.\nModel B had latency 7 ms.\n")
    b = prepare_bundle([src], tmp_path / "b")
    out = tmp_path / "out"
    out.mkdir()
    (out / "manuscript.md").write_text(MD)
    it = inventory(MD)
    return b, out, it


def write(tmp_path, rows, trailing=""):
    p = tmp_path / "ledger.jsonl"
    p.write_text("".join((r if isinstance(r, str) else json.dumps(r)) + "\n" for r in rows) + trailing)
    return p


def cls(n, c, fid=None, **kw):
    return {"finding_id": fid or f"c{n}", "obligation": f"classify:s:{n}", "classification": c, **kw}


def ver(ob, v, fid, sev="none", **kw):
    locator = "ll. 4" if ob == "cite:2" else "ll. 3"
    return {"finding_id": fid, "obligation": ob, "verdict": v, "severity": sev,
            "evidence": [{"source_key": "src01", "locator": locator}], "explanation": "x", **kw}


def parse(tmp_path, ctx, rows, attempt="att1", context="ctx", trailing=""):
    b, out, it = ctx
    obs = set(review.base_obligations(it, out))
    return review.parse_ledger(write(tmp_path, rows, trailing), attempt, context, obs, it, b)


def test_every_sentence_has_classify_obligation(ctx):
    b, out, it = ctx
    obs = review.base_obligations(it, out)
    assert [o for o in obs if o.startswith("classify:")] == ["classify:s:1", "classify:s:2", "classify:s:3"]
    assert "support:s:1" in obs and "support:s:2" not in obs
    assert {"cite:1", "cite:2"} <= set(obs)


def test_omitted_uncited_sentence_not_assessed(tmp_path, ctx):
    b, out, it = ctx
    led = parse(tmp_path, ctx, [cls(1, "attributed_finding"), cls(3, "proposed_work"),
                                ver("support:s:1", "supported", "f1"), ver("cite:1", "supported", "f2"),
                                ver("cite:2", "supported", "f3")])
    obs = review.derived_obligations(review.base_obligations(it, out), led)
    cov = review.coverage(obs, led)
    assert cov["partial"] is True
    assert "classify:s:2" in cov["categories"]["classify"]["not_assessed"]


def test_uncited_factual_classification_creates_support_obligation(tmp_path, ctx):
    b, out, it = ctx
    led = parse(tmp_path, ctx, [cls(2, "factual_claim")])
    obs = review.derived_obligations(review.base_obligations(it, out), led)
    assert "support:s:2" in obs
    assert "support:s:2" in review.coverage(obs, led)["categories"]["support"]["not_assessed"]


def test_two_citations_one_inspected(tmp_path, ctx):
    b, out, it = ctx
    led = parse(tmp_path, ctx, [ver("cite:1", "supported", "f1")])
    cov = review.coverage(review.base_obligations(it, out), led)
    assert cov["categories"]["cite"]["not_assessed"] == ["cite:2"]


def test_supported_rows_require_the_evidence_locator(tmp_path, ctx):
    led = parse(tmp_path, ctx, [
        ver("support:s:1", "supported", "missing", evidence=[{"source_key": "src01"}]),
        ver("cite:1", "supported", "missing-cite", evidence=[{"source_key": "src01"}]),
        ver("cite:2", "supported", "wrong-cite", evidence=[{"source_key": "src01", "locator": "ll. 3"}]),
    ])
    assert led.state("support:s:1") == "invalid_row"
    assert led.state("cite:1") == "invalid_row"
    assert led.state("cite:2") == "invalid_row"
    reasons = {r["obligation"]: r["reason"] for r in led.rejected}
    assert "missing locator" in reasons["support:s:1"] and "missing locator" in reasons["cite:1"]
    assert "cited source" in reasons["cite:2"] and "ll. 4" in reasons["cite:2"]


def test_conflicting_duplicates_conflict(tmp_path, ctx):
    led = parse(tmp_path, ctx, [ver("cite:1", "supported", "f1"), ver("cite:1", "contradicted", "f2")])
    assert led.state("cite:1") == "conflict" and len(led.conflicts["cite:1"]) == 2


def test_identical_duplicates_collapse(tmp_path, ctx):
    led = parse(tmp_path, ctx, [ver("cite:1", "supported", "f1"), ver("cite:1", "supported", "f2")])
    assert led.state("cite:1") == "ok" and len(led.accepted["cite:1"]) == 1


def test_truncated_last_line_ignored_middle_rejected(tmp_path, ctx):
    led = parse(tmp_path, ctx, [ver("cite:1", "supported", "f1"), "{bad json", ver("cite:2", "supported", "f2")],
                trailing='{"finding_id": "f9", "obli')
    assert led.truncated and led.state("cite:1") == "ok" and led.state("cite:2") == "ok"
    assert any(r["reason"] == "unparseable" for r in led.rejected)


def test_wrong_field_for_obligation_rejected(tmp_path, ctx):
    led = parse(tmp_path, ctx, [{"finding_id": "f1", "obligation": "classify:s:1", "verdict": "supported"},
                                ver("cite:1", "maybe", "f2"), ver("nope:1", "supported", "f3"),
                                {**ver("cite:2", "supported", "f4"), "evidence": [{"source_key": "src01", "locator": "ll. 99"}]}])
    assert led.state("classify:s:1") == "invalid_row" and led.state("cite:1") == "invalid_row"
    assert led.state("cite:2") == "invalid_row"
    reasons = {r["reason"] for r in led.rejected}
    assert any("unknown obligation" in r for r in reasons) and any("locator" in r for r in reasons)


def test_duplicate_finding_id_rejected(tmp_path, ctx):
    led = parse(tmp_path, ctx, [ver("cite:1", "supported", "f1"), ver("cite:2", "supported", "f1")])
    assert led.state("cite:2") == "invalid_row"


def test_continuation_context_mismatch_rejected(tmp_path, ctx):
    base = parse(tmp_path, ctx, [ver("cite:1", "supported", "f1")])
    cont = parse(tmp_path, ctx, [ver("cite:2", "supported", "g1")], attempt="att2", context="other")
    merged = review.merge(base, cont)
    assert merged.state("cite:2") == "missing"
    assert any(r["reason"] == "context_mismatch" for r in merged.rejected)


def test_continuation_cannot_overwrite_discharged(tmp_path, ctx):
    base = parse(tmp_path, ctx, [ver("cite:1", "supported", "f1")])
    cont = parse(tmp_path, ctx, [ver("cite:1", "contradicted", "g1"), ver("cite:2", "supported", "g2")],
                 attempt="att2")
    merged = review.merge(base, cont)
    assert merged.accepted["cite:1"][0].data["verdict"] == "supported"
    assert merged.state("cite:2") == "ok"
    assert any(r["reason"] == "already_discharged" for r in merged.rejected)


def test_continuation_resolves_conflict(tmp_path, ctx):
    base = parse(tmp_path, ctx, [ver("cite:1", "supported", "f1"), ver("cite:1", "contradicted", "f2")])
    cont = parse(tmp_path, ctx, [ver("cite:1", "supported", "g1")], attempt="att2")
    assert review.merge(base, cont).state("cite:1") == "ok"


def test_dangling_finding_ref(tmp_path, ctx):
    led = parse(tmp_path, ctx, [ver("cite:1", "supported", "f1")])
    from mrmaliang import brief
    card = {"rubric_id": "mrmaliang-rubric", "rubric_sha": brief.rubric_sha(),
            "dimensions": {"reasoning": {"score": 3, "finding_ids": ["f1", "zzz"]}}}
    probs = review.scorecard_problems(card, led, brief.rubric())
    assert probs["dangling"] == ["zzz"] and probs["unsupported_score"] == ["reasoning"]


def test_centrality_from_completion_and_ledger(tmp_path, ctx):
    b, out, it = ctx
    led = parse(tmp_path, ctx, [cls(2, "factual_claim", central=True)])
    central = review.centrality(it, {"central_claims": ["Model A had latency 4 ms [@src01, ll. 3; @src01, ll. 4]."]}, led)
    assert central == {"s:1", "s:2"}
