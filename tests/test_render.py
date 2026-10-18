from pathlib import Path

import pytest

from mrmaliang import render
from assets_helpers import make_figure, make_table


def test_bar_figure_renders_png_svg(tmp_path):
    d = make_figure(tmp_path / "out")
    r = render.render_figure(d, tmp_path / "r")
    assert r["ok"], r["problems"]
    png = tmp_path / "r" / "figure.png"
    assert png.stat().st_size > 1000 and (tmp_path / "r" / "figure.svg").exists()
    assert set(r["render"]) == {"data_sha", "spec_sha", "renderer_version", "output_sha"}


@pytest.mark.parametrize("kind", ["line", "scatter", "histogram"])
def test_other_kinds(tmp_path, kind):
    rows = "model,ms\n1,4\n2,7\n3,5\n"
    r = render.render_figure(make_figure(tmp_path / "out", kind=kind, rows=rows), tmp_path / "r")
    assert r["ok"], r["problems"]


def test_errorbar(tmp_path):
    d = make_figure(tmp_path / "out", kind="errorbar", rows="model,ms,err\nA,4,1\nB,7,2\n")
    import json
    spec = json.loads((d / "spec.json").read_text())
    spec["error"] = "err"
    (d / "spec.json").write_text(json.dumps(spec))
    assert render.render_figure(d, tmp_path / "r")["ok"]


def test_missing_units_problem(tmp_path):
    r = render.render_figure(make_figure(tmp_path / "out", units=False), tmp_path / "r")
    assert any("units" in p for p in r["problems"])
    assert (tmp_path / "r" / "figure.png").exists()


def test_missing_column_problem(tmp_path):
    r = render.render_figure(make_figure(tmp_path / "out", rows="a,b\n1,2\n"), tmp_path / "r")
    assert not r["ok"] and any("column" in p for p in r["problems"])


def test_unknown_transform_rejected():
    with pytest.raises(render.SpecError):
        render.apply_transforms([{"a": 1}], [{"op": "exec", "code": "x"}])


def test_transforms():
    rows = [{"g": "a", "v": 2.0, "t": 4.0}, {"g": "a", "v": 4.0, "t": 4.0}, {"g": "b", "v": 6.0, "t": 4.0}]
    assert render.apply_transforms(rows, [{"op": "mean_by", "group": "g", "column": "v"}]) == \
        [{"g": "a", "v": 3.0}, {"g": "b", "v": 6.0}]
    assert render.apply_transforms(rows, [{"op": "scale", "column": "v", "factor": 10}])[0]["v"] == 20.0
    assert render.apply_transforms(rows, [{"op": "percent", "column": "v", "of": "t"}])[0]["v"] == 50.0
    assert len(render.apply_transforms(rows, [{"op": "filter_eq", "column": "g", "value": "b"}])) == 1
    assert "w" in render.apply_transforms(rows, [{"op": "rename", "from": "v", "to": "w"}])[0]


def test_conceptual_svg_sanitised(tmp_path):
    d = tmp_path / "out" / "assets" / "figures" / "c"
    d.mkdir(parents=True)
    (d / "spec.json").write_text('{"kind": "conceptual", "caption": "Idea."}')
    (d / "figure.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg"><script>x</script></svg>')
    r = render.render_figure(d, tmp_path / "r")
    assert not r["ok"] and any("script" in p for p in r["problems"])
    (d / "figure.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="5" height="5"/></svg>')
    assert render.render_figure(d, tmp_path / "r2")["ok"]


def test_table_renders_with_units(tmp_path):
    r = render.render_table(make_table(tmp_path / "out"))
    assert r["ok"], r["problems"]
    assert "| part | n (items) |" in r["markdown"] and "| Total | 9 |" in r["markdown"]


def test_table_sum_check_fails_on_bad_total(tmp_path):
    r = render.render_table(make_table(tmp_path / "out", rows="part,n\nA,4\nB,5\nTotal,10\n"))
    assert not r["ok"] and any("aggregation" in p for p in r["problems"])


def test_table_column_sum_check(tmp_path):
    agg = [{"type": "sum", "of_columns": ["a", "b"], "equals_column": "t", "tolerance": 0}]
    d = make_table(tmp_path / "out", rows="part,a,b,t\nx,1,2,3\ny,1,1,3\n", aggregation=agg)
    r = render.render_table(d)
    assert any("row 1" in p for p in r["problems"])


def test_unit_not_repeated_when_column_is_the_unit(tmp_path):
    import json
    d = tmp_path / "out" / "assets" / "tables" / "u"
    d.mkdir(parents=True)
    (d / "table.csv").write_text("model,ms,latency\nA,4,4\n")
    (d / "spec.json").write_text(json.dumps({"caption": "c", "columns": [
        {"name": "model", "kind": "text"}, {"name": "ms", "kind": "number", "units": "ms"},
        {"name": "latency", "kind": "number", "units": "ms"}]}))
    md = render.render_table(d)["markdown"]
    assert "| model | ms | latency (ms) |" in md
