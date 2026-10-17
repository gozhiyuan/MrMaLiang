from mrmaliang.items import inventory, parse_locator

MD = """# Introduction {#sec:intro}

Sparse attention reduces cost [@src01, p. 2; @src02, ll. 3-4]. It was proposed in 2019, e.g. by Child et al. in their work [@src01].
See @fig:lat and @sec:intro for details.

- First list item cites [@repo, src/model.py:1-2].
- Second item has no citation.

$$ E = mc^2 $$ {#eq:energy}

{{figure:lat}}

| model | acc |
|---|---|
| A [@src02, ll. 1-2] | 0.9 |

: Accuracy table {#tbl:acc}

```
not a sentence [@nope]
```

# Methods

We use $x^2$. Fig. 3 shows it.
"""


def test_sentence_ids_and_citations():
    it = inventory(MD)
    first = it.sentences[0]
    assert first.id == "s:1" and first.section == "sec:intro"
    assert first.text.startswith("Sparse attention reduces cost")
    cites = [c for c in it.citations if c.sentence_id == "s:1"]
    assert [(c.key, c.locator) for c in cites] == [("src01", "p. 2"), ("src02", "ll. 3-4")]
    assert [c.id for c in cites] == ["cite:1", "cite:2"]
    assert all(c.key != "nope" for c in it.citations)


def test_abbreviations_not_split():
    it = inventory(MD)
    texts = [s.text for s in it.sentences]
    assert any(t.startswith("It was proposed in 2019, e.g. by Child et al. in their work") for t in texts)
    assert "Fig. 3 shows it." in texts


def test_list_items_table_rows_captions():
    it = inventory(MD)
    kinds = {s.kind for s in it.sentences}
    assert {"sentence", "list_item", "table_row", "caption"} <= kinds
    row = [s for s in it.sentences if s.kind == "table_row" and "[@" in s.text][0]
    assert any(c.sentence_id == row.id and c.key == "src02" for c in it.citations)


def test_labels_assets_equations():
    it = inventory(MD)
    assert it.figures == ["lat"] and it.equations == ["energy"]
    assert "acc" in it.tables
    assert ("s:3", "fig:lat") in it.label_refs and ("s:3", "sec:intro") in it.label_refs
    assert [s["id"] for s in it.sections] == ["sec:intro", "sec:methods"]


def test_duplicate_and_unicode_headings():
    md = "# Résumé\n\nText one.\n\n# Résumé\n\nText two.\n"
    a, b = inventory(md), inventory(md)
    assert [s["id"] for s in a.sections] == ["sec:résumé", "sec:résumé-2"]
    assert a.to_json() == b.to_json() and a.sha() == b.sha()


def test_parse_locators():
    assert parse_locator("p. 12") == {"kind": "page", "start": 12, "end": 12}
    assert parse_locator("pp. 12-14") == {"kind": "page", "start": 12, "end": 14}
    assert parse_locator("ll. 40-55") == {"kind": "lines", "start": 40, "end": 55}
    assert parse_locator("src/x.py:10-30") == {"kind": "repo", "path": "src/x.py", "start": 10, "end": 30}
    assert parse_locator("src/x.py") == {"kind": "repo", "path": "src/x.py", "start": None, "end": None}
    assert parse_locator(None) == {"kind": "none"}
    assert parse_locator("chapter 3")["kind"] == "other"
