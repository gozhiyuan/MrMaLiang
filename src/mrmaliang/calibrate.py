"""Compare research-review dispositions with human labels. Reports agreement; never sets thresholds."""

from __future__ import annotations

from .review import CATEGORIES, Ledger


def report(human_rows: list[dict], ledger: Ledger) -> dict:
    out = {c: {"n": 0, "agree": 0, "unassessed_by_model": 0, "confusion": {}} for c in CATEGORIES}
    for h in human_rows:
        ob = h.get("obligation", "")
        cat = ob.split(":", 1)[0]
        if cat not in out:
            continue
        field = "classification" if cat == "classify" else "verdict"
        want = h.get(field)
        c = out[cat]
        c["n"] += 1
        d = ledger.disposition(ob)
        got = d.get(field) if d else None
        if got is None:
            c["unassessed_by_model"] += 1
            got = "not_assessed"
        c["confusion"].setdefault(want, {}).setdefault(got, 0)
        c["confusion"][want][got] += 1
        if got == want:
            c["agree"] += 1
    for c in out.values():
        c["rate"] = round(c["agree"] / c["n"], 4) if c["n"] else None
    return out
