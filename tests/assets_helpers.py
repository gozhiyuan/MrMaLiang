import json
from pathlib import Path


def make_figure(out: Path, fid="lat", kind="bar", rows="model,ms\nA,4\nB,7\n", units=True, transformations=(),
                provenance=None):
    d = out / "assets" / "figures" / fid
    d.mkdir(parents=True, exist_ok=True)
    (d / "data.csv").write_text(rows)
    spec = {"kind": kind, "caption": "Latency by model.",
            "x": {"column": "model", "label": "Model", **({"units": "-"} if units else {})},
            "y": {"column": "ms", "label": "Latency", **({"units": "ms"} if units else {})},
            "transformations": list(transformations), "discussed_in": ["sec:a"]}
    (d / "spec.json").write_text(json.dumps(spec))
    if provenance is not None:
        (d / "provenance.json").write_text(json.dumps(provenance))
    return d


def make_table(out: Path, tid="acc", rows="part,n\nA,4\nB,5\nTotal,9\n", aggregation=None, provenance=None,
               qualitative=False):
    d = out / "assets" / "tables" / tid
    d.mkdir(parents=True, exist_ok=True)
    (d / "table.csv").write_text(rows)
    (d / "spec.json").write_text(json.dumps({
        "caption": "Counts.", "columns": [{"name": "part", "kind": "text"}, {"name": "n", "units": "items", "kind": "number"}],
        "aggregation": aggregation if aggregation is not None else
        [{"type": "sum", "of_rows": [0, 1], "equals_row": 2, "columns": ["n"], "tolerance": 0.001}],
        "qualitative": qualitative, "discussed_in": ["sec:a"]}))
    if provenance is not None:
        (d / "provenance.json").write_text(json.dumps(provenance))
    return d
