"""Host rendering of figures and tables from data + declarative specs. The agent never draws or runs code."""

from __future__ import annotations

import csv
import hashlib
import json
import shutil
import sys
from pathlib import Path

from . import bounded
from .sanitize import SvgRejected, clean_svg

KINDS = {"bar", "line", "scatter", "histogram", "errorbar", "conceptual"}
TRANSFORMS = {"scale", "log10", "percent", "filter_eq", "mean_by", "rename"}


class SpecError(Exception):
    pass


def _sha(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest() if p.exists() else ""


def _num(v):
    try:
        return float(v)
    except (TypeError, ValueError):
        return v


def load_table_csv(path: Path) -> list[dict]:
    with open(path, newline="") as f:
        return [{k.strip(): _num(v.strip()) for k, v in row.items() if k is not None} for row in csv.DictReader(f)]


def apply_transforms(rows: list[dict], ops: list[dict]) -> list[dict]:
    import math

    rows = [dict(r) for r in rows]
    for op in ops:
        kind = op.get("op")
        if kind not in TRANSFORMS:
            raise SpecError(f"unknown transformation {kind!r}")
        if kind == "scale":
            for r in rows:
                r[op["column"]] = float(r[op["column"]]) * float(op["factor"])
        elif kind == "log10":
            for r in rows:
                r[op["column"]] = math.log10(float(r[op["column"]]))
        elif kind == "percent":
            for r in rows:
                r[op["column"]] = 100.0 * float(r[op["column"]]) / float(r[op["of"]])
        elif kind == "filter_eq":
            rows = [r for r in rows if str(r.get(op["column"])) == str(op["value"])
                    or _num(r.get(op["column"])) == _num(op["value"])]
        elif kind == "mean_by":
            groups: dict = {}
            for r in rows:
                groups.setdefault(r[op["group"]], []).append(float(r[op["column"]]))
            rows = [{op["group"]: g, op["column"]: sum(v) / len(v)} for g, v in groups.items()]
        elif kind == "rename":
            rows = [{(op["to"] if k == op["from"] else k): v for k, v in r.items()} for r in rows]
    return rows


def _label(axis: dict) -> str:
    units = axis.get("units")
    return f"{axis.get('label', axis.get('column', ''))}" + (f" ({units})" if units and units != "-" else "")


def _spec_problems(spec: dict, rows: list[dict]) -> list[str]:
    problems = []
    kind = spec.get("kind")
    if kind not in KINDS:
        return [f"unknown figure kind {kind!r}"]
    if kind == "conceptual":
        return []
    cols = set(rows[0]) if rows else set()
    for ax in ("x", "y"):
        a = spec.get(ax) or {}
        if kind == "histogram" and ax == "x":
            continue
        if not a.get("column") or a["column"] not in cols:
            problems.append(f"{ax} column {a.get('column')!r} not in data")
        if not a.get("label"):
            problems.append(f"{ax} axis label missing")
        if not a.get("units"):
            problems.append(f"{ax} axis units missing")
    if kind == "errorbar" and spec.get("error") not in cols:
        problems.append("errorbar needs an existing error column")
    return problems


def _figure_main(fig_dir: str, out_dir: str) -> None:
    """Runs in a bounded subprocess."""
    import matplotlib

    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    fd, od = Path(fig_dir), Path(out_dir)
    spec = json.loads((fd / "spec.json").read_text())
    rows = apply_transforms(load_table_csv(fd / "data.csv"), spec.get("transformations", []))
    kind = spec["kind"]
    x, y = spec.get("x", {}), spec["y"]
    fig, ax = plt.subplots(figsize=(6, 4))
    series = spec.get("series")
    groups = {}
    for r in rows:
        groups.setdefault(r.get(series) if series else None, []).append(r)
    for i, (g, rs) in enumerate(groups.items()):
        xs = [r[x["column"]] for r in rs] if x.get("column") else None
        ys = [r[y["column"]] for r in rs]
        lab = str(g) if g is not None else None
        if kind == "bar":
            if len(groups) > 1:
                pos = [j + i * 0.8 / len(groups) for j in range(len(rs))]
                ax.bar(pos, ys, width=0.8 / len(groups), label=lab)
                ax.set_xticks(range(len(rs)), [str(v) for v in xs])
            else:
                ax.bar([str(v) for v in xs], ys, label=lab)
        elif kind == "line":
            ax.plot(xs, ys, marker="o", label=lab)
        elif kind == "scatter":
            ax.scatter(xs, ys, label=lab)
        elif kind == "histogram":
            ax.hist(ys, label=lab)
        elif kind == "errorbar":
            ax.errorbar(xs, ys, yerr=[r[spec["error"]] for r in rs], fmt="o", capsize=3, label=lab)
    if kind != "histogram":
        ax.set_xlabel(_label(x))
    ax.set_ylabel(_label(y) if kind != "histogram" else "Count")
    if kind == "histogram":
        ax.set_xlabel(_label(y))
    if series:
        ax.legend()
    fig.tight_layout()
    fig.savefig(od / "figure.svg")
    fig.savefig(od / "figure.png", dpi=150)
    plt.close(fig)


def render_figure(fig_dir: Path, out_dir: Path | None = None) -> dict:
    import matplotlib

    fig_dir = Path(fig_dir)
    out_dir = Path(out_dir or fig_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    problems: list[str] = []
    try:
        spec = json.loads((fig_dir / "spec.json").read_text())
    except (FileNotFoundError, json.JSONDecodeError) as e:
        return {"ok": False, "problems": [f"spec.json unreadable: {e}"], "png": None, "svg": None, "render": {}}
    if spec.get("kind") == "conceptual":
        try:
            svg = clean_svg((fig_dir / "figure.svg").read_text())
        except (FileNotFoundError, SvgRejected) as e:
            return {"ok": False, "problems": [f"conceptual SVG rejected: {e}"], "png": None, "svg": None,
                    "render": {}}
        (out_dir / "figure.svg").write_text(svg)
        png = None
        if shutil.which("rsvg-convert"):
            r = bounded.run(["rsvg-convert", "-f", "png", "-o", str(out_dir / "figure.png"), str(out_dir / "figure.svg")],
                            cwd=out_dir, timeout=60)
            png = out_dir / "figure.png" if r.returncode == 0 else None
        if png is None:
            problems.append("conceptual figure not rasterised (rsvg-convert unavailable); SVG only")
        return {"ok": True, "problems": problems, "png": png, "svg": out_dir / "figure.svg",
                "render": {"data_sha": "", "spec_sha": _sha(fig_dir / "spec.json"),
                           "renderer_version": "svg-sanitiser", "output_sha": _sha(out_dir / "figure.svg")}}
    try:
        rows = apply_transforms(load_table_csv(fig_dir / "data.csv"), spec.get("transformations", []))
    except FileNotFoundError:
        return {"ok": False, "problems": ["data.csv missing"], "png": None, "svg": None, "render": {}}
    except (SpecError, KeyError, ValueError) as e:
        return {"ok": False, "problems": [f"transformation failed: {e}"], "png": None, "svg": None, "render": {}}
    problems += _spec_problems(spec, rows)
    fatal = [p for p in problems if "not in data" in p or "unknown figure kind" in p or "errorbar needs" in p]
    if fatal:
        return {"ok": False, "problems": problems, "png": None, "svg": None, "render": {}}
    try:
        r = bounded.run([sys.executable, "-c", "import sys; from mrmaliang.render import _figure_main; "
                         "_figure_main(sys.argv[1], sys.argv[2])", str(fig_dir), str(out_dir)],
                        cwd=out_dir, timeout=120)
    except bounded.BoundedTimeout as e:
        return {"ok": False, "problems": problems + [str(e)], "png": None, "svg": None, "render": {}}
    png = out_dir / "figure.png"
    if r.returncode != 0 or not png.exists():
        return {"ok": False, "problems": problems + [f"render failed: {r.stderr.decode(errors='replace')[-500:]}"],
                "png": None, "svg": None, "render": {}}
    if png.stat().st_size == 0:
        problems.append("rendered PNG is empty")
    return {"ok": not any("empty" in p for p in problems), "problems": problems, "png": png,
            "svg": out_dir / "figure.svg",
            "render": {"data_sha": _sha(fig_dir / "data.csv"), "spec_sha": _sha(fig_dir / "spec.json"),
                       "renderer_version": f"matplotlib {matplotlib.__version__}", "output_sha": _sha(png)}}


def _fmt(v) -> str:
    if isinstance(v, float) and v.is_integer():
        return str(int(v))
    return str(v)


def render_table(tbl_dir: Path) -> dict:
    tbl_dir = Path(tbl_dir)
    problems: list[str] = []
    try:
        spec = json.loads((tbl_dir / "spec.json").read_text())
        rows = load_table_csv(tbl_dir / "table.csv")
    except (FileNotFoundError, json.JSONDecodeError) as e:
        return {"ok": False, "problems": [f"table unreadable: {e}"], "markdown": ""}
    if not rows:
        return {"ok": False, "problems": ["table.csv has no rows"], "markdown": ""}
    headers = list(rows[0])
    units = {c["name"]: c.get("units") for c in spec.get("columns", [])}
    for c in spec.get("columns", []):
        if c.get("kind") == "number" and not c.get("units"):
            problems.append(f"numeric column {c['name']} has no units")
        if c["name"] not in headers:
            problems.append(f"declared column {c['name']} not in table.csv")
    head = [h + (f" ({units[h]})" if units.get(h) and units[h] != "-" else "") for h in headers]
    md = ["| " + " | ".join(head) + " |", "|" + "|".join("---" for _ in head) + "|"]
    md += ["| " + " | ".join(_fmt(r[h]) for h in headers) + " |" for r in rows]
    for agg in spec.get("aggregation", []) or []:
        fn = (lambda v: sum(v)) if agg.get("type") == "sum" else (lambda v: sum(v) / len(v))
        tol = float(agg.get("tolerance", 0))
        try:
            if "of_rows" in agg:
                for col in agg.get("columns", []):
                    vals = [float(rows[i][col]) for i in agg["of_rows"]]
                    want = float(rows[agg["equals_row"]][col])
                    if abs(fn(vals) - want) > tol:
                        problems.append(f"aggregation failed: row {agg['equals_row']} {col} = {_fmt(want)} "
                                        f"but {agg.get('type')} of rows {agg['of_rows']} = {_fmt(fn(vals))}")
            elif "of_columns" in agg:
                for i, r in enumerate(rows):
                    got = fn([float(r[c]) for c in agg["of_columns"]])
                    if abs(got - float(r[agg["equals_column"]])) > tol:
                        problems.append(f"aggregation failed: row {i} {agg['equals_column']} = "
                                        f"{_fmt(r[agg['equals_column']])} but {agg.get('type')} = {_fmt(got)}")
        except (KeyError, IndexError, ValueError, TypeError, ZeroDivisionError) as e:
            problems.append(f"aggregation could not be checked: {e!r}")
    return {"ok": not problems, "problems": problems, "markdown": "\n".join(md)}
