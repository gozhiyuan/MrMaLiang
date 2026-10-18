"""T05: the content policy applies to the fully expanded document the renderer consumes."""
import json
import re
import os
import subprocess

import pytest

from mrmaliang import app, tools
from conftest import GOOD_DRAFT, fake_writes

BASE = GOOD_DRAFT["out/manuscript.md"]


def table(cells_csv, caption="Counts.", qualitative=True):
    return {"out/assets/tables/t/table.csv": cells_csv,
            "out/assets/tables/t/spec.json": json.dumps({"caption": caption, "qualitative": qualitative,
                                                         "columns": [{"name": "item", "kind": "text"},
                                                                     {"name": "note", "kind": "text"}]})}


def draft(settings, source_file, monkeypatch, pandoc, files, q):
    tools.doctor(settings.home, pandoc_path=pandoc)
    fake_writes(monkeypatch, {**GOOD_DRAFT, **files})
    r = app.draft(settings, q, [source_file])
    assert r["export"] is not None, r
    return r["export"]


def latex(pandoc, v):
    return subprocess.run([pandoc, "manuscript.md", "-t", "latex"], cwd=v, capture_output=True, text=True).stdout


def html(pandoc, v):
    return subprocess.run([pandoc, "manuscript.md", "-t", "html", "-s", "--metadata", "pagetitle=x"], cwd=v,
                          capture_output=True, text=True).stdout


def test_event_handler_in_cell_never_active(settings, source_file, monkeypatch, pandoc):
    md = BASE + "\nSee @tbl:t.\n\n{{table:t}}\n"
    v = draft(settings, source_file, monkeypatch, pandoc,
              {"out/manuscript.md": md, **table('item,note\nA,<img src=x onerror=window.REVIEW_PROBE=1>\n')}, "T05a")
    out = html(pandoc, v)
    assert "<img src=x" not in out and "onerror=window" not in out.replace("&lt;img src=x onerror=window", "")
    assert "&lt;img" in out  # shown as text
    assert (v / "assets-source" / "tables" / "t" / "table.csv").exists()  # original kept as evidence


def test_raw_tex_in_cells_and_captions_cannot_include(settings, source_file, monkeypatch, pandoc, tmp_path):
    canary = tmp_path / "canary.tex"
    canary.write_text("CANARY-T05")
    md = BASE + "\nSee @tbl:t.\n\n{{table:t}}\n"
    v = draft(settings, source_file, monkeypatch, pandoc,
              {"out/manuscript.md": md,
               **table(f"item,note\nA,\\input{{{canary}}}\nB,$\\input{{{canary}}}$\n", caption=f"Cap \\input{{{canary}}}.")},
              "T05b")
    tex = latex(pandoc, v)
    assert "\\input{" not in tex
    out = subprocess.run([pandoc, "manuscript.md", "-o", "x.html", "-s", "--metadata", "pagetitle=x"], cwd=v)
    assert "CANARY-T05" not in (v / "x.html").read_text()


def test_prose_raw_html_and_tex_removed_consistently(settings, source_file, monkeypatch, pandoc):
    md = BASE + "\nInline <script>window.X=1</script> and \\input{/etc/hosts} text.\n"
    v = draft(settings, source_file, monkeypatch, pandoc, {"out/manuscript.md": md}, "T05c")
    assert "<script>" not in html(pandoc, v)
    assert "\\input{" not in latex(pandoc, v)
    assert "content removed from rendering" in (v / "delivery-report.md").read_text()


def test_metadata_title_is_not_active(settings, source_file, monkeypatch, pandoc):
    files = dict(GOOD_DRAFT)
    files["out/completion.json"] = json.dumps({"title": "<script>alert(1)</script>", "sections": ["A"]})
    tools.doctor(settings.home, pandoc_path=pandoc)
    fake_writes(monkeypatch, files)
    r = app.draft(settings, "T05d", [source_file])
    from mrmaliang.export import _render_format
    assert _render_format(settings.home, r["export"], "html", pandoc).startswith("ok")
    assert "<script>alert" not in (r["export"] / "manuscript.html").read_text()


@pytest.mark.parametrize("target", ["assets/../../../../etc/hosts", "/etc/hosts", "file:///etc/hosts",
                                    "https://example.com/x.png", "assets-source/tables/t/table.csv"])
def test_prose_image_paths_confined(settings, source_file, monkeypatch, pandoc, target):
    md = BASE + f"\n![x]({target})\n"
    v = draft(settings, source_file, monkeypatch, pandoc, {"out/manuscript.md": md}, f"T05e {target}")
    assert target not in (v / "manuscript.md").read_text()


def test_symlink_escape_in_assets_rejected(tmp_path):
    from mrmaliang.sanitize import safe_asset_path

    root = tmp_path / "v"
    (root / "assets").mkdir(parents=True)
    os.symlink("/etc/hosts", root / "assets" / "link.png")
    assert not safe_asset_path("assets/link.png", root)
    (root / "assets" / "ok.png").write_bytes(b"x")
    assert safe_asset_path("assets/ok.png", root)


def test_rejected_svg_becomes_placeholder_not_active(settings, source_file, monkeypatch, pandoc):
    md = BASE + "\nSee @fig:c.\n\n{{figure:c}}\n"
    files = {"out/manuscript.md": md, "out/assets/figures/c/spec.json": '{"kind": "conceptual", "caption": "Idea."}',
             "out/assets/figures/c/figure.svg":
                 '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">'
                 '<image xlink:href="file:///etc/hosts"/></svg>'}
    v = draft(settings, source_file, monkeypatch, pandoc, files, "T05f")
    md_out = (v / "manuscript.md").read_text()
    assert "[asset unavailable: fig:c" in md_out and "figure.svg" not in md_out
    assert not (v / "assets" / "figures" / "c").exists()


def test_valid_refs_and_citations_survive_sanitization(settings, source_file, monkeypatch, pandoc):
    md = (BASE + "\nBad <b onclick=x>bold</b>. See @tbl:t and @eq:e [@src01, ll. 4].\n\n"
          "$$ E = m $$ {#eq:e}\n\n{{table:t}}\n")
    v = draft(settings, source_file, monkeypatch, pandoc,
              {"out/manuscript.md": md, **table("item,note\nA,fine\n", qualitative=True)}, "T05g")
    from mrmaliang.export import _render_format
    assert _render_format(settings.home, v, "html", pandoc).startswith("ok")
    out = (v / "manuscript.html").read_text()
    assert 'href="#tbl-t"' in out and 'href="#eq-e"' in out and 'href="#sec-intro"' in out
    assert not re.search(r"<b[^>]*onclick", out) and "onclick=" not in out.split("<body")[1].replace("&lt;", "")
    assert 'data-cites="src01"' in out
