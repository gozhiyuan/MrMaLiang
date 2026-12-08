import json
import subprocess

import pytest

from mrmaliang.xref import AssetIndex, rewrite

MD = """# Introduction {#sec:intro}

See @sec:methods, @fig:lat, @tbl:acc and @eq:mass. Source [@src01, p. 2].

# Methods {#sec:methods}

## Detail

$$ E = mc^2 $$ {#eq:mass}

{{figure:lat}}

{{table:acc}}
"""
ASSETS = AssetIndex(figures={"lat": {"caption": "Latency.", "image": "assets/figures/lat/figure.png"}},
                    tables={"acc": {"caption": "Accuracy.", "markdown": "| a | b |\n|---|---|\n| 1 | 2 |"}})


def test_five_kinds_rewritten():
    out, problems = rewrite(MD, ASSETS)
    assert "# Introduction {#sec-intro}" in out
    assert "[Section 2](#sec-methods)" in out
    assert "[Figure 1](#fig-lat)" in out and "[Table 1](#tbl-acc)" in out and "[Equation 1](#eq-mass)" in out
    assert "[]{#eq-mass}" in out and "\\qquad (1)" in out and "{#eq:mass}" not in out
    assert "![Figure 1: Latency.](assets/figures/lat/figure.png){#fig-lat}" in out
    assert "::: {#tbl-acc}" in out and ": Table 1: Accuracy." in out
    assert "## Detail" in out
    assert "[@src01, p. 2]" in out
    assert problems == ["unreferenced: sec:intro"]


def test_code_blocks_untouched():
    md = "# A {#sec:a}\n\nRef @sec:a.\n\n```\n@fig:x {{figure:y}}\n```\n\nInline `@sec:a` stays.\n"
    out, problems = rewrite(md, AssetIndex())
    assert "@fig:x {{figure:y}}" in out and "`@sec:a`" in out
    assert "Ref [Section 1](#sec-a)." in out
    assert problems == []


def test_mixed_cite_group():
    md = "# A\n\nText [@src01, p. 2; @fig:a].\n\n{{figure:a}}\n"
    out, _ = rewrite(md, AssetIndex(figures={"a": {"caption": "C", "image": "assets/figures/a/figure.png"}}))
    assert "Text [@src01, p. 2] ([Figure 1](#fig-a))." in out


def test_label_only_group():
    md = "# A {#sec:a}\n\nSee [@sec:a].\n"
    out, _ = rewrite(md, AssetIndex())
    assert "See [Section 1](#sec-a)." in out


def test_undefined_ref_and_missing_asset_problems():
    md = "# A\n\nSee @fig:nope.\n\n{{table:ghost}}\n"
    out, problems = rewrite(md, AssetIndex())
    assert "??(fig:nope)" in out
    assert any("undefined reference @fig:nope" in p for p in problems)
    assert any("missing table asset ghost" in p for p in problems)


def test_unreferenced_label_reported():
    md = "# A {#sec:a}\n\nNo refs.\n"
    _, problems = rewrite(md, AssetIndex())
    assert "unreferenced: sec:a" in problems


@pytest.mark.needs_pandoc
def test_pandoc_renders_without_citeproc_warnings(pandoc, tmp_path):
    out, _ = rewrite(MD, ASSETS)
    (tmp_path / "refs.json").write_text(json.dumps([{"id": "src01", "type": "article-journal", "title": "T",
                                                     "author": [{"family": "Doe"}], "issued": {"date-parts": [[2020]]}}]))
    # Older pandoc writes internal links as \hyperlink{id}, newer pandoc 3 as \hyperref[id].
    for to, needles in (("html", ('href="#fig-lat"',)),
                        ("latex", ("\\hyperlink{eq-mass}", "\\hyperref[eq-mass]"))):
        r = subprocess.run([pandoc, "-f", "markdown", "-t", to, "--citeproc", "--bibliography",
                            str(tmp_path / "refs.json")], input=out, capture_output=True, text=True)
        assert r.returncode == 0, r.stderr
        assert "citation" not in r.stderr.lower(), r.stderr
        assert any(n in r.stdout for n in needles), r.stdout


# Live draft 2026-10-18: a single `#` title above `##` sections produced "Section 1.6" for the sixth section.
TITLED = """# A Paper Title

## Abstract {#sec:abstract}

Text.

## Scope {#sec:scope}

See @sec:gaps and @sec:detail.

### Detail {#sec:detail}

```
# not a heading
```

## Gaps {#sec:gaps}

Text.
"""


def test_single_title_is_not_numbered():
    out, problems = rewrite(TITLED, AssetIndex())
    assert "[Section 3](#sec-gaps)" in out and "[Section 2.1](#sec-detail)" in out, out
    assert not [p for p in problems if "gaps" in p or "detail" in p or "unknown" in p]


def test_several_top_level_headings_are_still_sections():
    out, _ = rewrite(MD, ASSETS)
    assert "[Section 2](#sec-methods)" in out
