"""T06: one inventory covers prose, captions and table rows from assets."""
import json

import pytest

from mrmaliang import checks, readiness, review, validate
from mrmaliang.items import inventory
from mrmaliang.provenance import attest
from mrmaliang.sources import prepare_bundle

MD = "# Findings {#sec:f}\n\nResult [@src01, ll. 3]. See @tbl:t and @fig:c.\n\n{{table:t}}\n\n{{figure:c}}\n"


@pytest.fixture
def world(tmp_path, home):
    src = tmp_path / "s.md"
    src.write_text("# R\n\nModel A had latency 4 ms.\nModel B had latency 7 ms.\n")
    b = prepare_bundle([src], tmp_path / "b")
    attest(home, "source", "src01", "t", b.entries[0].sha256)
    out = tmp_path / "out"
    t = out / "assets" / "tables" / "t"
    t.mkdir(parents=True)
    (t / "spec.json").write_text(json.dumps({"caption": "Methods compared [@src01, ll. 4].", "qualitative": True,
                                             "columns": [{"name": "method", "kind": "text"},
                                                         {"name": "note", "kind": "text"}]}))
    (t / "table.csv").write_text('method,note\nA,"Fast [@src01, ll. 3; @src01, ll. 4]"\nB,Uses less memory\n')
    c = out / "assets" / "figures" / "c"
    c.mkdir(parents=True)
    (c / "spec.json").write_text(json.dumps({"kind": "conceptual", "caption": "Attention is quadratic."}))
    (c / "figure.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg"/>')
    (out / "manuscript.md").write_text(MD)
    return home, b, out, tmp_path


def test_captions_and_rows_are_items_with_locations(world):
    home, b, out, _ = world
    it = inventory(MD, out)
    kinds = [(s.kind, s.location) for s in it.sentences]
    assert ("caption", "assets/tables/t/spec.json#caption") in kinds
    assert ("table_row", "assets/tables/t/table.csv#row0") in kinds
    assert ("table_row", "assets/tables/t/table.csv#row1") in kinds
    assert ("caption", "assets/figures/c/spec.json#caption") in kinds
    assert it.sentences[0].location == "manuscript.md:3"
    row0 = next(s for s in it.sentences if s.location.endswith("#row0"))
    assert [c.key for c in it.citations if c.sentence_id == row0.id] == ["src01", "src01"]
    assert not any("method: method" in s.text for s in it.sentences)  # header row is not an item


def test_ghost_citation_in_cell_blocks_readiness(world):
    home, b, out, tmp = world
    t = out / "assets" / "tables" / "t" / "table.csv"
    t.write_text("method,note\nA,Claim [@ghost]\n")
    it = inventory(MD, out)
    assert "ghost" in [c.key for c in it.citations]
    assert any("@ghost" in p for p in validate.manuscript_problems(out, b))
    res = checks.run_checks(out, b, None, dest=tmp / "checks")
    base = review.base_obligations(it, out)
    rows = [{"finding_id": str(n), "obligation": ob,
             **({"classification": "interpretation"} if ob.startswith("classify:") else
                {"verdict": "supported", "explanation": "x", "evidence": [{"source_key": "src01", "locator": "ll. 3"}]})}
            for n, ob in enumerate(base)]
    (tmp / "l.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rows))
    led = review.parse_ledger(tmp / "l.jsonl", "a", "ctx", set(base), it, b)
    rd = readiness.compute(validate.manuscript_problems(out, b), b, it, res, base, led, set(), None, home)
    assert rd["research_ready"] is False
    assert rd["citation_identity"]["pass"] is False and rd["manuscript_complete"]["pass"] is False


def test_each_citation_in_a_cell_needs_its_own_judgment(world):
    home, b, out, tmp = world
    it = inventory(MD, out)
    row0 = next(s for s in it.sentences if s.location.endswith("#row0"))
    cites = [c.id for c in it.citations if c.sentence_id == row0.id]
    base = review.base_obligations(it, out)
    assert set(cites) <= set(base) and f"support:{row0.id}" in base
    (tmp / "l.jsonl").write_text(json.dumps({"finding_id": "f", "obligation": cites[0], "verdict": "supported",
                                             "explanation": "x",
                                             "evidence": [{"source_key": "src01", "locator": "ll. 3"}]}) + "\n")
    led = review.parse_ledger(tmp / "l.jsonl", "a", "ctx", set(base), it, b)
    assert cites[1] in review.coverage(base, led)["categories"]["cite"]["not_assessed"]


def test_uncited_row_and_conceptual_caption_need_classification(world):
    home, b, out, _ = world
    it = inventory(MD, out)
    base = review.base_obligations(it, out)
    row1 = next(s for s in it.sentences if s.location.endswith("#row1"))
    fig_cap = next(s for s in it.sentences if s.location == "assets/figures/c/spec.json#caption")
    assert f"classify:{row1.id}" in base and f"classify:{fig_cap.id}" in base


def test_caption_or_cell_edit_changes_identity(world):
    home, b, out, _ = world
    before = inventory(MD, out).sha()
    t = out / "assets" / "tables" / "t" / "table.csv"
    t.write_text(t.read_text().replace("less memory", "more memory"))
    assert inventory(MD, out).sha() != before


def test_malformed_asset_is_an_explicit_diagnostic(world):
    home, b, out, _ = world
    (out / "assets" / "tables" / "t" / "spec.json").write_text("{bad")
    it = inventory(MD, out)
    assert any("tbl:t" in d for d in it.diagnostics)
    assert any("tbl:t" in p for p in validate.manuscript_problems(out, b))
