"""F01: no Markdown attribute or link target can become active output, in assets or prose."""
import json
import subprocess

import pytest

from mrmaliang import app, export, package, tools
from conftest import GOOD_DRAFT, fake_writes

BASE = GOOD_DRAFT["out/manuscript.md"]
ATTR = "[click](https://example.invalid){onclick=window.REVIEW_PROBE=1}"
JS = "[run](javascript:window.REVIEW_PROBE=1)"


import re

# citeproc legitimately emits data-cites on citation spans; anything else is content-controlled.
ACTIVE_ATTR = re.compile(r"<[a-zA-Z][^>]*\s(on\w+|style|data-(?!cites\b)[\w-]+)\s*=", re.I)
ACTIVE_URL = re.compile(r"""(href|src)\s*=\s*["']?\s*javascript:""", re.I)
# Pandoc's own relative column widths on wide tables: this exact form, numbers only.
COLUMN_WIDTH = re.compile(r'<col style="width: \d+(\.\d+)?%" />')


def inactive(html: str) -> bool:
    """No executable attribute on a real tag and no javascript: URL; payloads may remain as escaped text."""
    html = COLUMN_WIDTH.sub("", html)
    return not ACTIVE_ATTR.search(html) and not ACTIVE_URL.search(html) and "<span onmouseover" not in html


def draft(settings, source_file, monkeypatch, pandoc, files, q):
    tools.doctor(settings.home, pandoc_path=pandoc)
    fake_writes(monkeypatch, {**GOOD_DRAFT, **files})
    d = app.draft(settings, q, [source_file])
    v = d["export"]
    assert export._render_format(settings.home, v, "html", pandoc).startswith("ok")
    return v, (v / "manuscript.html").read_text()


def table(cell, caption="Notes."):
    return {"out/assets/tables/t/table.csv": f'item,note\nA,"{cell}"\n',
            "out/assets/tables/t/spec.json": json.dumps({"caption": caption, "qualitative": True})}


@pytest.mark.parametrize("payload", [ATTR, JS, "[x](#ok){style=x data-x=1}", "<span onmouseover=x>y</span>"])
def test_table_cell_payloads_inactive(settings, source_file, monkeypatch, pandoc, payload):
    md = BASE + "\nSee @tbl:t.\n\n{{table:t}}\n"
    v, html = draft(settings, source_file, monkeypatch, pandoc, {"out/manuscript.md": md, **table(payload)},
                    f"F01 cell {payload[:12]}")
    assert inactive(html), [m.group(0) for m in ACTIVE_ATTR.finditer(COLUMN_WIDTH.sub("", html))]
    assert 'href="#tbl-t"' in html


@pytest.mark.parametrize("payload", [ATTR, JS])
def test_caption_payloads_inactive(settings, source_file, monkeypatch, pandoc, payload):
    md = BASE + "\nSee @tbl:t.\n\n{{table:t}}\n"
    v, html = draft(settings, source_file, monkeypatch, pandoc,
                    {"out/manuscript.md": md, **table("ok", caption=f"Cap {payload}")}, f"F01 cap {payload[:8]}")
    assert inactive(html)


@pytest.mark.parametrize("payload", [ATTR, JS, "# Head {onclick=x}", "::: {onclick=x}\ntext\n:::"])
def test_prose_payloads_inactive(settings, source_file, monkeypatch, pandoc, payload):
    md = BASE + f"\n{payload}\n"
    v, html = draft(settings, source_file, monkeypatch, pandoc, {"out/manuscript.md": md}, f"F01 prose {payload[:8]}")
    assert inactive(html)
    tex = subprocess.run([pandoc, "manuscript.md", "-t", "latex"], cwd=v, capture_output=True, text=True).stdout
    assert "\\href{javascript" not in tex


def test_legitimate_content_still_renders(settings, source_file, monkeypatch, pandoc):
    md = (BASE + "\nA [link](https://example.org) and [anchor](#sec-intro). See @tbl:t and @eq:e "
          "[@src01, ll. 4]. Math $a^2$.\n\n$$ E = m $$ {#eq:e}\n\n{{table:t}}\n")
    v, html = draft(settings, source_file, monkeypatch, pandoc,
                    {"out/manuscript.md": md, **table("cites [@src01, ll. 3] and $x_1$")}, "F01 legit")
    assert 'href="https://example.org"' in html and 'href="#sec-intro"' in html
    assert 'href="#tbl-t"' in html and 'href="#eq-e"' in html and 'id="tbl-t"' in html
    assert 'data-cites="src01"' in html
    assert "math" in html  # inline math survives in prose and cells


def test_package_applies_the_same_policy(settings, source_file, monkeypatch, pandoc):
    md = BASE + f"\n{ATTR}\n"
    tools.doctor(settings.home, pandoc_path=pandoc)
    fake_writes(monkeypatch, {**GOOD_DRAFT, "out/manuscript.md": md})
    d = app.draft(settings, "F01 package", [source_file])
    monkeypatch.setattr(package, "_render_format", lambda home, vdir, fmt, pd: "ok")
    p = package.build(settings, d["run_id"])
    assert "{onclick" not in (p["dir"] / "manuscript.md").read_text()
