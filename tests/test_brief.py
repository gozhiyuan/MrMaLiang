from mrmaliang import brief
from mrmaliang.sources import prepare_bundle
from conftest import FIXTURES


def test_draft_brief_lists_catalogue_keys(tmp_path):
    b = prepare_bundle([FIXTURES / "paper.md", FIXTURES / "notes.txt"], tmp_path / "b")
    text = brief.draft_brief("How does sparse attention scale?", "ML researchers", "review", 3000, b)
    assert "How does sparse attention scale?" in text
    assert "src01" in text and "src02" in text
    assert "out/manuscript.md" in text and "out/completion.json" in text
    assert "sources/text/" in text


def test_draft_brief_flags_failed_sources(tmp_path):
    bad = tmp_path / "x.docx"
    bad.write_bytes(b"x")
    b = prepare_bundle([bad, FIXTURES / "notes.txt"], tmp_path / "b")
    assert "unavailable" in brief.draft_brief("Q", "a", "review", 1000, b)


def test_skills_packaged_and_hashable():
    for name in ("draft", "review", "revise", "research-review"):
        assert len(brief.skill_text(name)) > 500
        assert len(brief.skill_sha(name)) == 64
    assert "[@src03, p. 12]" in brief.skill_text("draft")
    assert "{{figure:" in brief.skill_text("draft")
    assert "obligation" in brief.skill_text("research-review")


def test_rubric_dimensions_exact():
    r = brief.rubric()
    assert r["dimensions"] == ["source_provenance", "citation_support_coverage", "methodological_clarity",
                               "reasoning", "limitations", "presentation", "reproducibility"]
    assert len(brief.rubric_sha()) == 64


def test_research_review_brief_remaining():
    t = brief.research_review_brief("ctx123", ["cite:1", "s:4"])
    assert "ctx123" in t and "cite:1" in t
