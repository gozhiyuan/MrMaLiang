import pytest
import json

from mrmaliang import checks, validate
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


def test_bare_citation_requires_locator(tmp_path):
    b = prepare_bundle([FIXTURES / "notes.txt"], tmp_path / "b")
    out = _out(tmp_path, "# A\n\nClaim [@src01]. Another claim from @src01.\n")
    probs = validate.manuscript_problems(out, b)
    assert len(probs) == 2 and all("missing locator" in p for p in probs)


def test_repository_path_requires_lines(tmp_path):
    root, commit = make_repo(tmp_path / "repo")
    b = prepare_bundle([], tmp_path / "b", repo=RepoSpec(str(root), commit))
    out = _out(tmp_path, "# A\n\nClaim [@repo, src/model.py]. Another [@repo, src/model.py:1; src/model.py].\n")
    probs = validate.manuscript_problems(out, b)
    assert len(probs) == 2 and all("requires a line range" in p for p in probs)


def test_pdf_locator_requires_text_on_the_cited_page(tmp_path):
    pdf = make_pdf(tmp_path / "doc.pdf", ["extractable text", ""])
    b = prepare_bundle([pdf], tmp_path / "b")
    assert b.entry("src01").extraction == "partial" and b.page_count("src01") == 2
    out = _out(tmp_path, "# A\n\nFirst [@src01, p. 1]. Second [@src01, p. 2].\n")
    probs = validate.manuscript_problems(out, b)
    assert len(probs) == 1 and "p. 2" in probs[0] and "no text" in probs[0]
    with b.text_path("src01").open("a") as stored_text:
        stored_text.write("replacement text\n")
    assert any("bundle file changed" in p for p in validate.manuscript_problems(out, b))

    ambiguous = make_pdf(tmp_path / "ambiguous.pdf", ["extractable text", "", "<<page 2>>\nText on page 3"])
    b = prepare_bundle([ambiguous], tmp_path / "ambiguous-bundle")
    assert any("ambiguous page markers" in p for p in validate.manuscript_problems(out, b))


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


# From the first live draft (2026-10-18): reporting a code TODO is not a placeholder; inventing a section
# number in a hand-written link is a defect.
@pytest.mark.parametrize("text", [
    "A code comment records that other policies, such as decode-first, are a TODO [@src01, ll. 1].",
    "The comment `# TODO: support other policies` marks the gap [@src01, ll. 1].",
    'The code marks this as "TODO" [@src01, ll. 1].',
])
def test_reported_todo_is_not_a_placeholder(tmp_path, text):
    b = prepare_bundle([FIXTURES / "notes.txt"], tmp_path / "b")
    probs = validate.manuscript_problems(_out(tmp_path, f"# A\n\n{text}\n"), b)
    assert not any("placeholder" in p for p in probs), probs


@pytest.mark.parametrize("text", ["TODO: write this section [@src01, ll. 1].", "Results are TBD [@src01, ll. 1].",
                                  "[TODO] add numbers [@src01, ll. 1].", "We TODO fill this in [@src01, ll. 1]."])
def test_placeholder_markers_still_detected(tmp_path, text):
    b = prepare_bundle([FIXTURES / "notes.txt"], tmp_path / "b")
    probs = validate.manuscript_problems(_out(tmp_path, f"# A\n\n{text}\n"), b)
    assert any("placeholder" in p for p in probs), probs


@pytest.mark.parametrize("link", ["[Section 1.6](#sec-gaps)", "[Table 2](#tbl-x)", "[Fig. 3](#fig-y)",
                                  "[Eq. (4)](#eq-z)", "[§2](#sec-a)"])
def test_hand_numbered_internal_link_is_a_problem(tmp_path, link):
    b = prepare_bundle([FIXTURES / "notes.txt"], tmp_path / "b")
    probs = validate.manuscript_problems(_out(tmp_path, f"# A\n\nSee {link} for details [@src01, ll. 1].\n"), b)
    assert any("hand-numbered cross-reference" in p for p in probs), probs


def test_unnumbered_internal_link_is_fine(tmp_path):
    b = prepare_bundle([FIXTURES / "notes.txt"], tmp_path / "b")
    probs = validate.manuscript_problems(_out(tmp_path, "# A\n\nSee [the gaps](#sec-gaps) [@src01, ll. 1].\n"), b)
    assert not any("cross-reference" in p for p in probs), probs


# Live baseline 2026-10-19 wrote `[@repo, a.py:1-2; b.py:9]`: the keyless second locator was never checked.
@pytest.mark.parametrize("key", ["repo", "orca"])
def test_keyless_continuation_locator_is_checked(tmp_path, key):
    root, commit = make_repo(tmp_path / "repo")
    b = prepare_bundle([], tmp_path / "b", repo=RepoSpec(str(root), commit))
    b.entries[0].key = key
    ok = _out(tmp_path, f"# A\n\nFine [@{key}, src/model.py:1-2; src/model.py:5].\n")
    assert not [p for p in validate.manuscript_problems(ok, b) if "locator" in p or "path" in p]
    bad = _out(tmp_path, f"# A\n\nWrong [@{key}, src/model.py:1-2; src/model.py:900; src/missing.py:1; src/model.py].\n")
    probs = validate.manuscript_problems(bad, b)
    assert any("src/model.py:900" in p for p in probs) and any("src/missing.py" in p for p in probs), probs
    assert any("requires a line range" in p for p in probs), probs
    assert set(checks.run_checks(bad, b, None)["codebase"].failures()) == {"cite:2", "cite:3", "cite:4"}


def test_keyless_prose_in_group_is_not_a_locator(tmp_path):
    b = prepare_bundle([FIXTURES / "notes.txt"], tmp_path / "b")
    out = _out(tmp_path, "# A\n\nText [@src01, ll. 1; see also the appendix].\n")
    assert not [p for p in validate.manuscript_problems(out, b) if "locator" in p], validate.manuscript_problems(out, b)
