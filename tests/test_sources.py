import json
from pathlib import Path

import pytest

from mrmaliang.sources import PreparationError, RepoSpec, load_bundle, prepare_bundle
from conftest import FIXTURES, make_pdf, make_repo


def test_md_and_txt_keys_and_lines(tmp_path):
    b = prepare_bundle([FIXTURES / "paper.md", FIXTURES / "notes.txt"], tmp_path / "b")
    assert [e.key for e in b.entries] == ["src01", "src02"]
    e = [x for x in b.entries if x.original_path.endswith("notes.txt")][0]
    assert e.kind == "document" and e.extraction == "ok" and e.lines == 2
    md = [x for x in b.entries if x.original_path.endswith("paper.md")][0]
    assert md.title == "Sparse attention survey" and md.identity == "declared"
    assert b.text_path(md.key).read_text().startswith("# Sparse")
    assert json.loads((tmp_path / "b" / "inventory.json").read_text())[0]["key"] == "src01"
    assert "src01" in (tmp_path / "b" / "catalogue.md").read_text()
    assert load_bundle(tmp_path / "b").entries == b.entries


def test_pdf_pages_delimited(tmp_path):
    pdf = make_pdf(tmp_path / "doc.pdf", ["First page text here", "Second page talks about 42 widgets"])
    b = prepare_bundle([pdf], tmp_path / "b")
    e = b.entries[0]
    assert (e.kind, e.extraction, e.pages) == ("pdf", "ok", 2)
    text = b.text_path(e.key).read_text()
    assert "<<page 1>>" in text and "<<page 2>>" in text
    assert text.index("42 widgets") > text.index("<<page 2>>")
    assert "42 widgets" in b.page_text(e.key, 2)


def test_scanned_pdf_reported_failed(tmp_path):
    scanned = make_pdf(tmp_path / "scan.pdf", ["", ""], image_only=True)
    b = prepare_bundle([scanned, FIXTURES / "notes.txt"], tmp_path / "b")
    e = [x for x in b.entries if x.original_path.endswith("scan.pdf")][0]
    assert e.extraction == "failed" and any("no extractable text" in p for p in e.problems)


def test_all_empty_refused(tmp_path):
    empty = tmp_path / "empty.md"
    empty.write_text("   \n")
    with pytest.raises(PreparationError) as ei:
        prepare_bundle([empty], tmp_path / "b")
    assert "empty.md" in str(ei.value)


def test_unsupported_type_listed(tmp_path):
    x = tmp_path / "data.docx"
    x.write_bytes(b"PK")
    b = prepare_bundle([x, FIXTURES / "notes.txt"], tmp_path / "b")
    e = [x for x in b.entries if x.original_path.endswith(".docx")][0]
    assert e.extraction == "failed" and "unsupported" in e.problems[0]


def test_repo_archive_pinned(tmp_path):
    root, commit = make_repo(tmp_path / "repo")
    b = prepare_bundle([], tmp_path / "b", repo=RepoSpec(str(root), commit, ["src", "README.md"]))
    e = b.entry("repo")
    assert (e.kind, e.identity, e.csl["commit"]) == ("repo", "pinned", commit)
    assert (tmp_path / "b" / "repo" / "src" / "model.py").read_text().startswith("def f")
    assert not (tmp_path / "b" / "repo" / "setup.py").exists()
    assert b.repo_lines("src/model.py") == 6


def test_repo_code_not_executed(tmp_path):
    root, commit = make_repo(tmp_path / "repo")
    prepare_bundle([], tmp_path / "b", repo=RepoSpec(str(root), commit))
    assert not list(tmp_path.rglob("PWNED"))


def test_bib_import_stays_declared(tmp_path):
    bib = tmp_path / "refs.bib"
    bib.write_text('@article{paper,\n  title = {Sparse Attention Survey},\n  author = {Doe, Jane and Roe, R.},\n'
                   '  year = {2024},\n  doi = "10.1/xyz"\n}\n')
    b = prepare_bundle([FIXTURES / "paper.md"], tmp_path / "b", bib=bib)
    e = b.entries[0]
    assert e.identity == "declared" and e.identity_source == "bibtex"
    assert e.csl["DOI"] == "10.1/xyz" and e.csl["issued"] == {"date-parts": [[2024]]}
    assert e.csl["author"][0] == {"family": "Doe", "given": "Jane"}


def test_results_meta_completeness(tmp_path):
    csv = tmp_path / "r.csv"
    csv.write_text("model,acc\nA,0.91\n")
    meta = tmp_path / "m.json"
    meta.write_text(json.dumps({"dataset": "D", "method": "M", "configuration": "C"}))
    b = prepare_bundle([FIXTURES / "notes.txt"], tmp_path / "b", results=[(csv, meta)])
    e = b.entry("data01")
    assert e.kind == "empirical" and e.data_meta["complete"] is False
    assert "units" in e.data_meta["missing"]
