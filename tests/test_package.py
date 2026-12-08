import json

import pytest

from mrmaliang import app, package, research, tools
from mrmaliang.provenance import attest
from mrmaliang.sanitize import neutralize_math
from conftest import GOOD_DRAFT, fake_writes
from test_app_research import FULL, review_files, drafted


def test_neutralize_math_turns_denied_tex_into_code():
    md = "Text.\n\n$$ \\input{/etc/passwd} $$ {#eq:x}\n\nOk $$ a+b $$ and $\\write18{x}$.\n"
    out = neutralize_math(md)
    assert "\\input" in out and "```" in out and "$$ \\input" not in out
    assert "$$ a+b $$" in out and "`\\write18{x}`" in out


@pytest.fixture
def built(settings, source_file, monkeypatch, pandoc):
    tools.doctor(settings.home, pandoc_path=pandoc)
    d = drafted(settings, source_file, monkeypatch, "P1?")
    fake_writes(monkeypatch, review_files(FULL))
    research.research_review(settings, d["run_id"])
    return d


def test_package_binds_manuscript_sha(settings, built, monkeypatch):
    p = package.build(settings, built["run_id"])
    meta = json.loads((built["export"] / "export.json").read_text())
    pj = json.loads((p["dir"] / "package.json").read_text())
    assert pj["manuscript_sha"] == meta["manuscript_sha"]
    for f in ("manuscript.md", "references.json", "refs.bib", "manuscript.html", "readiness.json", "build-report.md"):
        assert (p["dir"] / f).exists(), f
    assert "review/ledger-merged.json" in pj["files"]
    assert "@article{src01" in (p["dir"] / "refs.bib").read_text() or "@misc{src01" in (p["dir"] / "refs.bib").read_text()
    if tools.pdf_engine(settings.home):
        assert p["formats"]["pdf"].startswith("ok"), p["formats"]
        assert p["ok"] and p["readiness"]["submission_ready"] is True, p
        with monkeypatch.context() as unavailable:
            unavailable.setattr(tools, "probe", lambda *args: tools.Pandoc(blocked="Pandoc unavailable"))
            blocked = package.build(settings, built["run_id"])
            assert not blocked["ok"] and not blocked["reused"]
            assert blocked["readiness"]["asset_checks"]["status"] == "blocked"
            assert blocked["problems"] == ["Pandoc unavailable"]
        assert package.build(settings, built["run_id"])["reused"]
    assert package.build(settings, built["run_id"])["dir"] == p["dir"]  # idempotent


def test_package_pdf_failure_delivers_rest(settings, built):
    data = json.loads(settings.home.tools_path.read_text())
    data["pdf_engine"] = {"name": "xelatex", "path": "/usr/bin/false", "sha256": tools.sha_file("/usr/bin/false")}
    settings.home.tools_path.write_text(json.dumps(data))
    p = package.build(settings, built["run_id"])
    assert not p["ok"] and p["formats"]["pdf"].startswith("error")
    assert (p["dir"] / "manuscript.html").exists() and (p["dir"] / "manuscript.md").exists()
    assert p["readiness"]["package_build"]["pass"] is False and p["readiness"]["submission_ready"] is False
    assert "pdf" in (p["dir"] / "build-report.md").read_text().lower()


def test_package_missing_asset_fails_build(settings, source_file, monkeypatch, pandoc):
    tools.doctor(settings.home, pandoc_path=pandoc)
    bad = dict(GOOD_DRAFT)
    bad["out/manuscript.md"] = GOOD_DRAFT["out/manuscript.md"] + "\nSee @fig:ghost.\n\n{{figure:ghost}}\n"
    fake_writes(monkeypatch, bad)
    d = app.draft(settings, "P2?", [source_file])
    p = package.build(settings, d["run_id"])
    assert not p["ok"] and any("ghost" in x for x in p["problems"])


def test_tex_input_refused(settings, source_file, monkeypatch, pandoc, tmp_path):
    tools.doctor(settings.home, pandoc_path=pandoc)
    canary = tmp_path / "secret.tex"
    canary.write_text("CANARY-SECRET-TEXT")
    evil = dict(GOOD_DRAFT)
    evil["out/manuscript.md"] = GOOD_DRAFT["out/manuscript.md"] + f"\nSee @eq:x.\n\n$$ \\input{{{canary}}} $$ {{#eq:x}}\n"
    fake_writes(monkeypatch, evil)
    d = app.draft(settings, "P3?", [source_file])
    p = package.build(settings, d["run_id"])
    for f in ("manuscript.html", "manuscript.pdf"):
        if (p["dir"] / f).exists():
            assert b"CANARY-SECRET-TEXT" not in (p["dir"] / f).read_bytes()
    assert p["readiness"]["asset_checks"]["pass"] is False


def test_pdf_build_suppresses_latex_caption_label(settings, built, monkeypatch):
    from mrmaliang import bounded
    if not tools.pdf_engine(settings.home):
        pytest.skip("no PDF engine (xelatex or tectonic)")
    seen = {}
    real = bounded.run

    def spy(argv, **kw):
        if any(a.endswith(".pdf") for a in argv):
            seen["argv"] = argv
            hdr = [a.split("=", 1)[1] for a in argv if a.startswith("--include-in-header=")]
            seen["header"] = (kw["cwd"] / hdr[0]).read_text() if hdr else ""
        return real(argv, **kw)
    monkeypatch.setattr(bounded, "run", spy)
    package.build(settings, built["run_id"], force=True)
    assert "labelformat=empty" in seen.get("header", "")
