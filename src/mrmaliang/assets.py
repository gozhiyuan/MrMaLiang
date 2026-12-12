"""Validated readers for figure/table assets. Every consumer reads assets through here, so malformed
input becomes a per-asset diagnostic instead of an exception that could block delivery."""

from __future__ import annotations

import csv
import io
import json
import re
from dataclasses import dataclass, field
from pathlib import Path

ID_RE = re.compile(r"^[A-Za-z0-9_-]+$")
FIGURE_KINDS = {"bar", "line", "scatter", "histogram", "errorbar", "conceptual"}
TRANSFORMS = {"scale", "log10", "percent", "filter_eq", "mean_by", "rename"}


@dataclass
class Asset:
    id: str
    kind: str                      # figure | table
    dir: Path
    spec: dict = field(default_factory=dict)
    header: list[str] = field(default_factory=list)
    rows: list[dict] = field(default_factory=list)
    provenance: dict | None = None
    problems: list[str] = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return not self.problems

    @property
    def label(self) -> str:
        return ("fig:" if self.kind == "figure" else "tbl:") + self.id

    @property
    def caption(self) -> str:
        c = self.spec.get("caption", "")
        return c if isinstance(c, str) else ""

    @property
    def quantitative(self) -> bool:
        if self.kind == "figure":
            return self.spec.get("kind") != "conceptual"
        return not self.spec.get("qualitative")


def read_json_object(path: Path) -> tuple[dict | None, str | None]:
    try:
        obj = json.loads(path.read_text(errors="replace"))
    except FileNotFoundError:
        return None, f"{path.name} is missing"
    except json.JSONDecodeError as e:
        return None, f"{path.name} is not valid JSON ({e.msg} at line {e.lineno})"
    if not isinstance(obj, dict):
        return None, f"{path.name} must be a JSON object, not {type(obj).__name__}"
    return obj, None


def _num(v: str):
    try:
        return float(v)
    except ValueError:
        return v


def read_csv(path: Path) -> tuple[list[str], list[dict], list[str]]:
    try:
        text = path.read_text(errors="replace")
    except FileNotFoundError:
        return [], [], [f"{path.name} is missing"]
    try:
        raw = list(csv.reader(io.StringIO(text)))
    except csv.Error as e:
        return [], [], [f"{path.name} is not valid CSV ({e})"]
    raw = [r for r in raw if any(c.strip() for c in r)]
    if not raw:
        return [], [], [f"{path.name} is empty"]
    header = [h.strip() for h in raw[0]]
    problems = []
    if len(set(header)) != len(header) or not all(header):
        problems.append(f"{path.name} header has empty or duplicate column names")
    rows = []
    for i, r in enumerate(raw[1:]):
        if len(r) != len(header):
            problems.append(f"{path.name} row {i} has {len(r)} cells but the header has {len(header)}")
            continue
        rows.append({h: _num(c.strip()) for h, c in zip(header, r)})
    if not rows and not problems:
        problems.append(f"{path.name} has no data rows")
    return header, rows, problems


def _axis_problems(spec: dict, ax: str) -> list[str]:
    a = spec.get(ax)
    if not isinstance(a, dict):
        return [f"spec.{ax} must be an object with column/label/units"]
    return [] if isinstance(a.get("column"), str) else [f"spec.{ax}.column is missing"]


def _load(d: Path, kind: str) -> Asset:
    a = Asset(id=d.name, kind=kind, dir=d)
    if not ID_RE.match(d.name):
        a.problems.append(f"asset id {d.name!r} is not allowed (letters, digits, '-' and '_')")
        return a
    spec, err = read_json_object(d / "spec.json")
    if err:
        a.problems.append(err)
        a.header, a.rows, probs = read_csv(d / ("data.csv" if kind == "figure" else "table.csv"))
        a.problems += probs if (d / ("data.csv" if kind == "figure" else "table.csv")).exists() else []
        return a
    a.spec = spec
    if not isinstance(spec.get("caption", ""), str):
        a.problems.append("spec.caption must be text")
    if (d / "provenance.json").exists():
        prov, err = read_json_object(d / "provenance.json")
        if err:
            a.problems.append(err)
        elif not isinstance(prov.get("rows", []), list):
            a.problems.append("provenance.rows must be a list")
        else:
            a.provenance = prov
    if kind == "figure":
        fk = spec.get("kind")
        if not isinstance(fk, str) or fk not in FIGURE_KINDS:
            a.problems.append(f"unknown figure kind {fk!r}")
            return a
        if fk == "conceptual":
            if not (d / "figure.svg").exists():
                a.problems.append("conceptual figure needs figure.svg")
            return a
        a.problems += _axis_problems(spec, "y") + ([] if fk == "histogram" else _axis_problems(spec, "x"))
        ops = spec.get("transformations", [])
        if not isinstance(ops, list) or not all(isinstance(o, dict) and isinstance(o.get("op"), str)
                                                and o["op"] in TRANSFORMS for o in ops):
            a.problems.append("spec.transformations must be a list of allowed typed operations")
        a.header, a.rows, probs = read_csv(d / "data.csv")
        a.problems += probs
        for ax in ("x", "y"):
            col = (spec.get(ax) or {}).get("column") if isinstance(spec.get(ax), dict) else None
            if col and a.header and col not in a.header:
                a.problems.append(f"{ax} column {col!r} not in data.csv")
    else:
        cols = spec.get("columns", [])
        if not isinstance(cols, list) or not all(isinstance(c, dict) and isinstance(c.get("name"), str) for c in cols):
            a.problems.append("spec.columns must be a list of objects with a name")
        agg = spec.get("aggregation", [])
        if agg is not None and not isinstance(agg, list):
            a.problems.append("spec.aggregation must be a list")
        a.header, a.rows, probs = read_csv(d / "table.csv")
        a.problems += probs
    return a


def load_figure(d: Path) -> Asset:
    return _load(Path(d), "figure")


def load_table(d: Path) -> Asset:
    return _load(Path(d), "table")


def load(out_dir: Path, label: str) -> Asset:
    kind, aid = label.split(":", 1)
    sub = "figures" if kind == "fig" else "tables"
    d = Path(out_dir) / "assets" / sub / aid
    if not d.is_dir():
        a = Asset(id=aid, kind="figure" if kind == "fig" else "table", dir=d)
        a.problems.append(f"placeholder {{{{{'figure' if kind == 'fig' else 'table'}:{aid}}}}} has no "
                          f"assets/{sub}/{aid} directory")
        return a
    return _load(d, "figure" if kind == "fig" else "table")
