import json

import pytest

from mrmaliang import provenance
from mrmaliang.sources import prepare_bundle
from assets_helpers import make_figure, make_table


@pytest.fixture
def bundle(tmp_path):
    src = tmp_path / "results.md"
    src.write_text("# Results\n\nModel A had latency 4 ms.\nModel B had latency 7 ms.\nTotal 1,250 items processed.\n")
    return prepare_bundle([src], tmp_path / "b")


PROV = {"rows": [{"rows": "all", "source_key": "src01", "locator": "ll. 3-4", "note": "results"}],
        "transformations": []}


def test_undeclared_without_provenance(tmp_path, bundle):
    d = make_figure(tmp_path / "out")
    assert provenance.data_status(d, bundle)["status"] == "undeclared"


def test_undeclared_when_rows_not_covered(tmp_path, bundle):
    prov = {"rows": [{"rows": [0, 0], "source_key": "src01", "locator": "ll. 3-3"}], "transformations": []}
    d = make_figure(tmp_path / "out", provenance=prov)
    st = provenance.data_status(d, bundle)
    assert st["status"] == "undeclared" and any("row 1" in p for p in st["problems"])


def test_evidence_checked_when_values_present(tmp_path, bundle):
    d = make_figure(tmp_path / "out", provenance=PROV)
    st = provenance.data_status(d, bundle)
    assert st["status"] == "evidence_checked", st["problems"]
    assert provenance.is_audited(st["status"])


def test_fabricated_values_with_plausible_locator_mismatch(tmp_path, bundle):
    d = make_figure(tmp_path / "out", rows="model,ms\nA,4\nB,9.5\n", provenance=PROV)
    st = provenance.data_status(d, bundle)
    assert st["status"] == "mismatch" and any("9.5" in p for p in st["problems"])
    assert not provenance.is_audited(st["status"])


def test_thousands_separator_matches(tmp_path, bundle):
    prov = {"rows": [{"rows": "all", "source_key": "src01", "locator": "ll. 5"}], "transformations": []}
    d = make_table(tmp_path / "out", rows="part,n\nTotal,1250\n", aggregation=[], provenance=prov)
    assert provenance.data_status(d, bundle)["status"] == "evidence_checked"


def test_unknown_source_in_provenance(tmp_path, bundle):
    prov = {"rows": [{"rows": "all", "source_key": "ghost", "locator": "p. 1"}], "transformations": []}
    st = provenance.data_status(make_figure(tmp_path / "out", provenance=prov), bundle)
    assert st["status"] == "undeclared" and any("ghost" in p for p in st["problems"])


def test_review_supported_promotes_declared_only(tmp_path, bundle):
    d = make_figure(tmp_path / "out", rows="model,ms\nA,4\nB,9.5\n", provenance=PROV)
    assert provenance.data_status(d, bundle, review_supported=True)["status"] == "mismatch"


def test_attestation_promotes_only_matching_sha(tmp_path, bundle, home):
    prov = {"rows": [{"rows": "all", "source_key": "src01", "locator": "ll. 1-2"}], "transformations": []}
    d = make_figure(tmp_path / "out", provenance=prov)  # values not on those lines -> mismatch
    st = provenance.data_status(d, bundle)
    assert st["status"] == "mismatch"
    d2 = make_figure(tmp_path / "out2", rows="model,ms\nA,1\nB,2\n",
                     provenance={"rows": [{"rows": "all", "source_key": "src01", "locator": "Figure 3"}],
                                 "transformations": []})
    st2 = provenance.data_status(d2, bundle)
    assert st2["status"] == "declared"  # locator the host cannot check
    provenance.attest(home, "data", "fig:lat", "alice", "wrong-sha")
    assert provenance.data_status(d2, bundle, attestations=provenance.attestations(home))["status"] == "declared"
    provenance.attest(home, "data", "fig:lat", "alice", st2["inputs_sha"])
    assert provenance.data_status(d2, bundle, attestations=provenance.attestations(home))["status"] == "attested"
    provenance.attest(home, "data", "fig:lat", "alice", st["inputs_sha"])
    assert provenance.data_status(d, bundle, attestations=provenance.attestations(home))["status"] == "mismatch"


def test_qualitative_and_conceptual(tmp_path, bundle):
    d = make_table(tmp_path / "out", rows="method,verdict\nA,good\n", aggregation=[], qualitative=True)
    assert provenance.data_status(d, bundle)["status"] == "qualitative"
    c = tmp_path / "out" / "assets" / "figures" / "c"
    c.mkdir(parents=True)
    (c / "spec.json").write_text('{"kind": "conceptual", "caption": "x"}')
    (c / "figure.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg"/>')
    assert provenance.data_status(c, bundle)["status"] == "conceptual"


def test_source_identity_effective(tmp_path, bundle, home):
    e = bundle.entries[0]
    assert provenance.effective_identity(e, home) == "declared"
    provenance.attest(home, "source", e.key, "bob", e.sha256)
    assert provenance.effective_identity(e, home) == "attested"


def test_resolve_identifiers_with_fake_fetch(tmp_path, home):
    src = tmp_path / "paper.md"
    src.write_text("# Attention Is All You Need\n\ntext\n")
    bib = tmp_path / "r.bib"
    bib.write_text('@article{paper,\n title={Attention Is All You Need},\n year={2017},\n doi={10.5555/x}\n}\n')
    b = prepare_bundle([src], tmp_path / "b", bib=bib)
    good = lambda url: json.dumps({"message": {"title": ["Attention is all you need"], "issued": {"date-parts": [[2017]]}}})
    assert provenance.resolve_identifiers(b, home, fetch=good) == {"src01": "resolved"}
    assert provenance.effective_identity(b.entries[0], home) == "resolved"
    bad = lambda url: json.dumps({"message": {"title": ["Something else"], "issued": {"date-parts": [[2017]]}}})
    assert provenance.resolve_identifiers(b, home, fetch=bad) == {"src01": "unresolvable"}
