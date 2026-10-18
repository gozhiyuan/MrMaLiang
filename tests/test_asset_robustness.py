"""T04: malformed optional assets never block delivery of an existing manuscript."""
import json

import pytest

from malaclaw import jobs
from malaclaw.store import Store
from mrmaliang import app, assets, render
from conftest import GOOD_DRAFT, fake_writes

MD = GOOD_DRAFT["out/manuscript.md"] + "\nSee @tbl:t and @fig:f.\n\n{{table:t}}\n\n{{figure:f}}\n"
GOOD_TABLE = {"out/assets/tables/t/table.csv": "part,n\nA,4\n",
              "out/assets/tables/t/spec.json": json.dumps({"caption": "Counts.", "columns": [
                  {"name": "part", "kind": "text"}, {"name": "n", "kind": "number", "units": "items"}]})}
GOOD_FIG = {"out/assets/figures/f/data.csv": "model,ms\nA,4\n",
            "out/assets/figures/f/spec.json": json.dumps({
                "kind": "bar", "caption": "Latency.", "x": {"column": "model", "label": "Model", "units": "-"},
                "y": {"column": "ms", "label": "Latency", "units": "ms"}})}

BROKEN = {
    "bad_json": {"out/assets/tables/t/spec.json": "{broken"},
    "array_spec": {"out/assets/tables/t/spec.json": "[1, 2]"},
    "missing_fig_data": {"out/assets/figures/f/data.csv": None},
    "ragged_csv": {"out/assets/tables/t/table.csv": "part,n\nA,4,9\nB\n"},
    "bad_transform": {"out/assets/figures/f/spec.json": json.dumps({
        "kind": "bar", "caption": "x", "x": {"column": "model", "label": "M", "units": "-"},
        "y": {"column": "ms", "label": "L", "units": "ms"}, "transformations": [{"op": "exec", "code": "1"}]})},
}


def files_with(change):
    files = {**GOOD_DRAFT, "out/manuscript.md": MD, **GOOD_TABLE, **GOOD_FIG}
    for k, v in change.items():
        if v is None:
            files.pop(k)
        else:
            files[k] = v
    return files


@pytest.mark.parametrize("case", sorted(BROKEN))
def test_malformed_asset_still_delivers_partial_draft(settings, source_file, monkeypatch, case):
    fake_writes(monkeypatch, files_with(BROKEN[case]))
    r = app.draft(settings, f"T04 {case}?", [source_file])
    assert r["status"] == "completed" and r["export"] is not None, r
    assert r["manuscript"] == "partial"
    report = (r["export"] / "delivery-report.md").read_text()
    asset = "tbl:t" if "tables" in next(iter(BROKEN[case])) else "fig:f"
    assert asset in report
    checks = json.loads((r["export"] / "checks" / ("tables.json" if asset.startswith("tbl") else "figures.json")).read_text())
    assert checks["items"][asset]["pass"] is False
    assert "[asset unavailable" in (r["export"] / "manuscript.md").read_text()
    # recovery is deterministic: re-finalizing makes no model call and reuses the export
    assert app.finalize(settings, r["run_id"]) == r["export"]
    assert jobs.status(Store(settings.home), settings.home, r["run_id"])["usage"]["invocations"]["value"] == 1


def test_render_timeout_is_a_named_failure(settings, source_file, monkeypatch):
    monkeypatch.setattr(render, "RENDER_TIMEOUT", 0.001)
    fake_writes(monkeypatch, files_with({}))
    r = app.draft(settings, "T04 timeout?", [source_file])
    assert r["export"] is not None and r["manuscript"] == "partial"
    assert "fig:f" in (r["export"] / "delivery-report.md").read_text()


def test_good_assets_complete(settings, source_file, monkeypatch):
    fake_writes(monkeypatch, files_with({}))
    r = app.draft(settings, "T04 good?", [source_file])
    assert r["export"] is not None
    assert "[asset unavailable" not in (r["export"] / "manuscript.md").read_text()


def test_incomplete_completion_json_is_recoverable_partial(settings, source_file, monkeypatch):
    files = dict(GOOD_DRAFT)
    files["out/completion.json"] = '{"title": "only a title"}'
    fake_writes(monkeypatch, files)
    r = app.draft(settings, "T04 completion?", [source_file])
    assert (r["status"], r["reason"]) == ("failed", "invalid_output")  # the job is not marked completed
    assert r["export"] is not None and r["manuscript"] == "partial"
    meta = json.loads((r["export"] / "export.json").read_text())
    assert meta["label"] == "partial-draft"
    assert any("output contract" in p for p in meta["problems"])


def test_absent_manuscript_is_still_a_failure(settings, source_file, monkeypatch):
    fake_writes(monkeypatch, {"out/completion.json": GOOD_DRAFT["out/completion.json"]})
    r = app.draft(settings, "T04 none?", [source_file])
    assert r["status"] == "failed" and r["export"] is None


def test_readers_report_problems(tmp_path):
    d = tmp_path / "assets" / "tables" / "t"
    d.mkdir(parents=True)
    (d / "spec.json").write_text("[]")
    (d / "table.csv").write_text("a,b\n1\n")
    t = assets.load_table(d)
    assert not t.ok and any("JSON object" in p for p in t.problems) and any("row 0" in p for p in t.problems)
