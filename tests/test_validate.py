import json

from mrmaliang import validate
from mrmaliang.sources import RepoSpec, prepare_bundle
from conftest import FIXTURES, make_pdf, make_repo


def _out(tmp_path, md, completion=True):
    out = tmp_path / "out"
    out.mkdir(exist_ok=True)
    (out / "manuscript.md").write_text(md)
    if completion:
        (out / "completion.json").write_text(json.dumps({"title": "T", "sections": ["A"], "gaps": []}))
    return out


def test_validator_ok(tmp_path):
    assert validate.draft_validator(_out(tmp_path, "# A\n\nText [@src01].\n")).ok


def test_validator_missing_completion_fails(tmp_path):
    v = validate.draft_validator(_out(tmp_path, "# A\n\nText.\n", completion=False))
    assert not v.ok and "completion.json" in v.problems[0]


def test_validator_empty_manuscript_fails(tmp_path):
    assert not validate.draft_validator(_out(tmp_path, "  \n")).ok


def test_manuscript_problems_unknown_key_and_page_range(tmp_path):
    pdf = make_pdf(tmp_path / "doc.pdf", ["page one text", "page two text"])
    b = prepare_bundle([pdf, FIXTURES / "notes.txt"], tmp_path / "b")
    P = [e.key for e in b.entries if e.kind == "pdf"][0]
    T = [e.key for e in b.entries if e.kind == "document"][0]
    out = _out(tmp_path, f"# A\n\nOne [@{P}, p. 2]. Two [@{P}, p. 9]. Three [@ghost]. Four [@{T}, ll. 1-2]. "
                         f"Five [@{T}, ll. 1-99].\n")
    probs = validate.manuscript_problems(out, b)
    assert any("unknown citation key @ghost" in p for p in probs)
    assert any("p. 9" in p and P in p for p in probs)
    assert any("ll. 1-99" in p for p in probs)
    assert not any("p. 2" in p for p in probs)


def test_repo_locator_checked(tmp_path):
    root, commit = make_repo(tmp_path / "repo")
    b = prepare_bundle([], tmp_path / "b", repo=RepoSpec(str(root), commit))
    out = _out(tmp_path, "# A\n\nOk [@repo, src/model.py:1-2]. Bad [@repo, src/missing.py:1]. "
                         "Long [@repo, src/model.py:1-80].\n")
    probs = validate.manuscript_problems(out, b)
    assert any("src/missing.py" in p for p in probs) and any("1-80" in p for p in probs)
    assert len(probs) == 2


def test_placeholder_and_empty_section_detection(tmp_path):
    b = prepare_bundle([FIXTURES / "notes.txt"], tmp_path / "b")
    out = _out(tmp_path, "# A\n\nTBD.\n\n# B\n\n# C\n\nLorem ipsum [citation needed] [@src01].\n")
    probs = validate.manuscript_problems(out, b)
    assert any("placeholder" in p and "TBD" in p for p in probs)
    assert any("[citation needed]" in p for p in probs)
    assert any("empty section" in p and "sec:b" in p for p in probs)


def test_zero_citations_problem(tmp_path):
    b = prepare_bundle([FIXTURES / "notes.txt"], tmp_path / "b")
    assert any("no citations" in p for p in validate.manuscript_problems(_out(tmp_path, "# A\n\nText.\n"), b))


def test_cited_failed_source(tmp_path):
    bad = tmp_path / "x.docx"
    bad.write_bytes(b"x")
    b = prepare_bundle([bad, FIXTURES / "notes.txt"], tmp_path / "b")
    key = [e.key for e in b.entries if e.extraction == "failed"][0]
    probs = validate.manuscript_problems(_out(tmp_path, f"# A\n\nX [@{key}].\n"), b)
    assert any("has no text" in p for p in probs)
