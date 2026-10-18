"""T10: numeric presence is not verification; review rows must carry evidence that addresses them."""
import json

import pytest

from mrmaliang import provenance, review
from mrmaliang.items import inventory
from mrmaliang.sources import prepare_bundle
from assets_helpers import make_figure, make_table


@pytest.fixture
def bundle(tmp_path):
    src = tmp_path / "r.md"
    src.write_text("# Results\n\nModel A had latency 4 ms.\nModel B had latency 7 ms.\nAll values: 4 7 9 ms.\n")
    other = tmp_path / "o.md"
    other.write_text("# Other\n\nUnrelated text about 4 ms.\n")
    return prepare_bundle([src, other], tmp_path / "b")


def key(b, name):
    return next(e.key for e in b.entries if e.original_path.endswith(name))


def prov(b, locator):
    return {"rows": [{"rows": "all", "source_key": key(b, "r.md"), "locator": locator}], "transformations": []}


def test_matching_rows_are_evidence_checked(tmp_path, bundle):
    d = make_figure(tmp_path / "o1", rows="model,ms\nA,4\nB,7\n", provenance=prov(bundle, "ll. 3-4"))
    assert provenance.data_status(d, bundle)["status"] == "evidence_checked"


def test_swapped_labels_are_not_verified(tmp_path, bundle):
    d = make_figure(tmp_path / "o2", rows="model,ms\nA,7\nB,4\n", provenance=prov(bundle, "ll. 3-4"))
    st = provenance.data_status(d, bundle)
    assert st["status"] == "values_present" and not provenance.is_audited(st["status"])
    assert any("same line" in p for p in st["problems"])


def test_broad_locator_with_all_numbers_is_not_verified(tmp_path, bundle):
    d = make_figure(tmp_path / "o3", rows="model,ms\nC,9\n", provenance=prov(bundle, "ll. 1-5"))
    assert provenance.data_status(d, bundle)["status"] == "values_present"


def test_changed_units_are_not_verified(tmp_path, bundle):
    d = make_figure(tmp_path / "o4", rows="model,ms\nA,4\nB,7\n", provenance=prov(bundle, "ll. 3-4"))
    spec = json.loads((d / "spec.json").read_text())
    spec["y"]["units"] = "s"
    (d / "spec.json").write_text(json.dumps(spec))
    st = provenance.data_status(d, bundle)
    assert st["status"] == "values_present" and any("units" in p for p in st["problems"])


def test_values_present_can_be_review_checked_but_mismatch_cannot(tmp_path, bundle):
    d = make_figure(tmp_path / "o5", rows="model,ms\nA,7\nB,4\n", provenance=prov(bundle, "ll. 3-4"))
    assert provenance.data_status(d, bundle, review_supported=True)["status"] == "review_checked"
    d2 = make_figure(tmp_path / "o6", rows="model,ms\nA,99\n", provenance=prov(bundle, "ll. 3-4"))
    assert provenance.data_status(d2, bundle, review_supported=True)["status"] == "mismatch"


# --- ledger evidence requirements -------------------------------------------------------------

MD = "# A\n\nModel A had latency 4 ms [@src01, ll. 3]. We think it is fast.\n"


def parse(tmp_path, bundle, rows):
    it = inventory(MD)
    base = review.base_obligations(it, tmp_path)
    p = tmp_path / "l.jsonl"
    p.write_text("".join(json.dumps(r) + "\n" for r in rows))
    return review.parse_ledger(p, "a", "ctx", set(base), it, bundle)


def test_supported_verdict_needs_evidence_and_explanation(tmp_path, bundle):
    led = parse(tmp_path, bundle, [
        {"finding_id": "1", "obligation": "support:s:1", "verdict": "supported", "explanation": "x"},
        {"finding_id": "2", "obligation": "cite:1", "verdict": "supported", "explanation": "",
         "evidence": [{"source_key": "src01", "locator": "ll. 3"}]}])
    assert led.state("support:s:1") == "invalid_row" and led.state("cite:1") == "invalid_row"
    reasons = " ".join(r["reason"] for r in led.rejected)
    assert "evidence" in reasons and "explanation" in reasons


def test_citation_judgment_must_address_the_cited_source(tmp_path, bundle):
    led = parse(tmp_path, bundle, [{"finding_id": "1", "obligation": "cite:1", "verdict": "supported",
                                    "explanation": "x", "evidence": [{"source_key": "src02", "locator": "ll. 3"}]}])
    assert led.state("cite:1") == "invalid_row"
    assert any("cited source" in r["reason"] for r in led.rejected)


def test_non_empirical_classifications_and_negative_verdicts_stay_expressible(tmp_path, bundle):
    led = parse(tmp_path, bundle, [
        {"finding_id": "1", "obligation": "classify:s:2", "classification": "interpretation"},
        {"finding_id": "2", "obligation": "support:s:1", "verdict": "insufficient_evidence",
         "explanation": "source only reports model B"}])
    assert led.state("classify:s:2") == "ok" and led.state("support:s:1") == "ok"
