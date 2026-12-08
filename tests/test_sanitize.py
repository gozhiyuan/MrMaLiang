import time

import pytest

from mrmaliang import bounded, sanitize
from mrmaliang.safe_eval import EvalRejected, evaluate

GOOD_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect x="1" y="1" width="5" height="5" fill="red"/><text x="1" y="9">A</text></svg>'


def test_svg_clean_roundtrip():
    out = sanitize.clean_svg(GOOD_SVG)
    assert "<rect" in out and ">A</text>" in out


@pytest.mark.parametrize("svg", [
    '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><image xlink:href="file:///etc/passwd"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><a href="https://evil"><text>x</text></a></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><rect onload="x()"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill:url(https://evil/x)"/></svg>',
    '<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg"><text>&x;</text></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div/></foreignObject></svg>',
    'not xml',
])
def test_svg_rejected(svg):
    with pytest.raises(sanitize.SvgRejected):
        sanitize.clean_svg(svg)


def test_svg_fragment_url_allowed():
    svg = '<svg xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="g"/></defs><rect fill="url(#g)"/></svg>'
    assert "url(#g)" in sanitize.clean_svg(svg)


def test_math_input_denied():
    assert sanitize.math_problems(r"\input{/etc/passwd}") == [r"\input"]
    assert sanitize.math_problems(r"\frac{a}{b} + \alpha") == []
    assert r"\write" in sanitize.math_problems(r"\immediate\write18{rm -rf /}")


@pytest.mark.needs_pandoc
def test_raw_content_detected_and_stripped(pandoc):
    md = "# A\n\nText <script>x</script>.\n\n```{=latex}\n\\input{/etc/passwd}\n```\n\n![x](/etc/img.png)\n"
    probs = sanitize.markdown_problems(md, pandoc)
    assert any("raw" in p for p in probs) and any("/etc/img.png" in p for p in probs)
    clean = sanitize.strip_raw(md, pandoc)
    assert "\\input" not in clean and "<script>" not in clean and "(removed: raw content)" in clean
    assert sanitize.markdown_problems(clean, pandoc) == []


@pytest.mark.needs_pandoc
def test_valid_asset_figure_survives_stripping(pandoc, tmp_path):
    """Pandoc 3 reads a standalone image as a Figure block. Removing an unsafe one must leave a good one alone."""
    asset = tmp_path / "assets" / "figures" / "lat.png"
    asset.parent.mkdir(parents=True)
    asset.write_bytes(b"png")
    figure = "![Figure 1: Latency by model.](assets/figures/lat.png){#fig-lat}\n"
    md = figure + "\n![x](/etc/img.png)\n"
    clean = sanitize.strip_raw(md, pandoc, root=tmp_path)
    assert "(removed: image outside assets)" in clean and "/etc/img.png" not in clean
    # The same block, caption and identifier included, not merely a mention of the file.
    assert sanitize._ast(clean, pandoc)["blocks"][0] == sanitize._ast(figure, pandoc)["blocks"][0]
    assert sanitize.markdown_problems(clean, pandoc, root=tmp_path) == []


def test_eval_basic():
    assert evaluate("2 * x + sqrt(9)", {"x": 4}) == 11.0
    assert evaluate("-x ** 2", {"x": 3}) == -9.0


@pytest.mark.parametrize("expr", ["9**9**9", "().__class__", "__import__('os')", "x.y", "[1,2]", "f(1)",
                                  "1" * 600, "+".join(["1"] * 300), "10 ** 400", "y + 1", "lambda: 1"])
def test_eval_rejected(expr):
    t = time.time()
    with pytest.raises(EvalRejected):
        evaluate(expr, {"x": 1})
    assert time.time() - t < 2


def test_bounded_timeout(tmp_path):
    with pytest.raises(bounded.BoundedTimeout):
        bounded.run(["sleep", "5"], cwd=tmp_path, timeout=1)


def test_bounded_ok(tmp_path):
    r = bounded.run(["sh", "-c", "pwd"], cwd=tmp_path, timeout=10)
    assert r.returncode == 0 and tmp_path.name in r.stdout.decode()
