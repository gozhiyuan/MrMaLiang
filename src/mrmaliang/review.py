"""Research-review obligations, ledger validation/merge and coverage. Pure code: the host defines the
denominator and computes coverage; the reviewer can neither remove obligations nor report counts."""

from __future__ import annotations

import copy
import hashlib
import json
import re
from dataclasses import dataclass, field
from pathlib import Path

from .items import Citation, Items, parse_locator
from .sources import Bundle
from .locators import locator_problem

CLASSIFICATIONS = {"factual_claim", "attributed_finding", "code_observation", "interpretation", "proposed_work",
                   "background_definition", "non_claim"}
NEEDS_SUPPORT = {"factual_claim", "attributed_finding", "code_observation"}
VERDICTS = {"supported", "partly_supported", "contradicted", "insufficient_evidence"}
UNRESOLVED_VERDICTS = {"partly_supported", "contradicted", "insufficient_evidence"}
SEVERITIES = {"critical", "major", "minor", "none"}
CATEGORIES = ("classify", "support", "cite", "asset")


def _canon(obj) -> str:
    return hashlib.sha256(json.dumps(obj, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def base_obligations(items: Items, out_dir: Path | None) -> list[str]:
    """Every obligation the review must discharge. Assets are read through the validated reader; an
    asset whose kind cannot be established keeps a conservative obligation instead of disappearing."""
    from .assets import load

    obs = [f"classify:{s.id}" for s in items.sentences]
    cited = {c.sentence_id for c in items.citations}
    obs += [f"support:{s.id}" for s in items.sentences if s.id in cited]
    obs += [c.id for c in items.citations]
    if out_dir is None:
        return obs
    for fid in items.figures:
        a = load(Path(out_dir), f"fig:{fid}")
        if not a.spec or a.quantitative:
            obs.append(f"asset:fig:{fid}")
    for tid in items.tables:
        d = Path(out_dir) / "assets" / "tables" / tid
        if not d.is_dir() and f"tbl:{tid}" not in items.placeholders:
            continue  # inline pipe table: its rows are already sentence items
        a = load(Path(out_dir), f"tbl:{tid}")
        if not a.spec or a.quantitative:
            obs.append(f"asset:tbl:{tid}")
    obs += [f"asset:eq:{e}" for e in items.equations]
    return obs


def context_sha(**parts) -> str:
    return _canon(parts)


@dataclass
class Row:
    row_id: str
    finding_ref: str
    obligation: str
    data: dict


@dataclass
class Ledger:
    context_sha: str
    accepted: dict[str, list[Row]] = field(default_factory=dict)
    rejected: list[dict] = field(default_factory=list)
    conflicts: dict[str, list[str]] = field(default_factory=dict)
    truncated: bool = False

    def state(self, obligation: str) -> str:
        if obligation in self.conflicts:
            return "conflict"
        if obligation in self.accepted:
            return "ok"
        if any(r.get("obligation") == obligation for r in self.rejected):
            return "invalid_row"
        return "missing"

    def disposition(self, obligation: str) -> dict | None:
        rows = self.accepted.get(obligation)
        return rows[0].data if rows and obligation not in self.conflicts else None

    def finding_refs(self) -> dict[str, str]:
        """local finding_id -> finding_ref, for accepted rows."""
        return {r.data["finding_id"]: r.finding_ref for rows in self.accepted.values() for r in rows}

    def rows(self) -> list[Row]:
        return [r for rows in self.accepted.values() for r in rows]


def _disp(d: dict) -> tuple:
    return (d.get("classification"), d.get("verdict"), d.get("severity", "none"), bool(d.get("central")))


def parse_ledger(path: Path, attempt_id: str, context: str, obligations: set[str], items: Items,
                 bundle: Bundle) -> Ledger:
    led = Ledger(context_sha=context)
    try:
        lines = Path(path).read_text(errors="replace").splitlines()
    except FileNotFoundError:
        return led
    parsed: list[tuple[int, dict]] = []
    for n, line in enumerate(lines, 1):
        if not line.strip():
            continue
        try:
            obj = json.loads(line)
            if not isinstance(obj, dict):
                raise ValueError
            parsed.append((n, obj))
        except ValueError:
            if n == len(lines):
                led.truncated = True
            else:
                led.rejected.append({"row_id": f"{attempt_id}:{n}", "reason": "unparseable", "line": line[:200]})
    # Classifications create support obligations for uncited checkable sentences.
    allowed = set(obligations)
    for _, obj in parsed:
        ob = str(obj.get("obligation", ""))
        classification = obj.get("classification")
        if ob.startswith("classify:") and ob in obligations and isinstance(classification, str) \
                and classification in NEEDS_SUPPORT:
            allowed.add("support:" + ob[len("classify:"):])
    citations = {c.id: c for c in items.citations}
    seen_findings: set[str] = set()
    for n, obj in parsed:
        rid = f"{attempt_id}:{n}"
        ob = str(obj.get("obligation", ""))
        reason = _row_problem(obj, ob, allowed, bundle, citations)
        fid = obj.get("finding_id")
        if reason is None and (not isinstance(fid, str) or not fid):
            reason = "missing finding_id"
        if reason is None and fid in seen_findings:
            reason = f"duplicate finding_id {fid}"
        if reason:
            led.rejected.append({"row_id": rid, "obligation": ob or None, "reason": reason})
            continue
        seen_findings.add(fid)
        row = Row(rid, f"{attempt_id}:{fid}", ob, obj)
        existing = led.accepted.get(ob)
        if existing is None:
            led.accepted[ob] = [row]
        elif _disp(existing[0].data) == _disp(obj):
            continue  # identical disposition collapses
        else:
            led.conflicts.setdefault(ob, [existing[0].row_id]).append(rid)
    return led


def _row_problem(obj: dict, ob: str, allowed: set[str], bundle: Bundle,
                 citations: dict[str, Citation]) -> str | None:
    if ob not in allowed:
        return f"unknown obligation {ob!r}"
    kind = ob.split(":", 1)[0]
    classification, verdict, severity = obj.get("classification"), obj.get("verdict"), obj.get("severity", "none")
    if kind == "classify":
        if "verdict" in obj:
            return "classify rows take a classification, not a verdict"
        if not isinstance(classification, str) or classification not in CLASSIFICATIONS:
            return f"invalid classification {obj.get('classification')!r}"
    else:
        if "classification" in obj:
            return f"{kind} rows take a verdict, not a classification"
        if not isinstance(verdict, str) or verdict not in VERDICTS:
            return f"invalid verdict {obj.get('verdict')!r}"
    if not isinstance(severity, str) or severity not in SEVERITIES:
        return f"invalid severity {obj.get('severity')!r}"
    evidence = obj.get("evidence") or []
    if not isinstance(evidence, list):
        return "evidence must be a list"
    if kind != "classify":
        if not str(obj.get("explanation") or "").strip():
            return "a verdict needs an explanation"
        if obj.get("verdict") in ("supported", "partly_supported") and not evidence:
            return "a supported/partly supported verdict needs evidence (source_key + locator)"
    for ev in evidence:
        if not isinstance(ev, dict):
            return "evidence entries must be objects"
        key = ev.get("source_key")
        if not isinstance(key, str):
            return "evidence source_key must be text"
        msg = locator_problem(bundle, key, ev.get("locator"))
        if msg:
            return f"evidence locator: {msg}"
    if kind == "cite" and obj.get("verdict") in ("supported", "partly_supported"):
        want = citations.get(ob)
        if want is None:
            return f"no citation occurrence for {ob}"
        locator = parse_locator(want.locator)
        if not any(ev.get("source_key") == want.key and parse_locator(ev.get("locator")) == locator
                   for ev in evidence):
            return f"evidence does not match the locator for cited source @{want.key} ({want.locator or 'missing'})"
    return None


def merge(base: Ledger, cont: Ledger) -> Ledger:
    out = copy.deepcopy(base)
    if cont.context_sha != base.context_sha:
        for rows in cont.accepted.values():
            for r in rows:
                out.rejected.append({"row_id": r.row_id, "obligation": None, "reason": "context_mismatch"})
        return out
    out.rejected += [dict(r) for r in cont.rejected]
    out.truncated = out.truncated or cont.truncated
    for ob, rows in cont.accepted.items():
        if base.state(ob) == "ok":
            out.rejected += [{"row_id": r.row_id, "obligation": None, "reason": "already_discharged"} for r in rows]
            continue
        if ob in cont.conflicts:
            out.conflicts[ob] = list(cont.conflicts[ob])
            out.accepted[ob] = rows
            continue
        out.accepted[ob] = rows
        out.conflicts.pop(ob, None)
        # earlier invalid rows for this obligation no longer define its state
        out.rejected = [r for r in out.rejected if r.get("obligation") != ob]
    return out


def derived_obligations(base: list[str], ledger: Ledger) -> list[str]:
    out = list(base)
    have = set(out)
    for ob, rows in ledger.accepted.items():
        if ob.startswith("classify:") and ob not in ledger.conflicts \
                and rows[0].data.get("classification") in NEEDS_SUPPORT:
            sup = "support:" + ob[len("classify:"):]
            if sup not in have:
                out.append(sup)
                have.add(sup)
    return out


def _norm(t: str) -> str:
    return re.sub(r"\s+", " ", t).strip()


def centrality(items: Items, completion: dict, ledger: Ledger | None) -> set[str]:
    claims = {_norm(c) for c in (completion or {}).get("central_claims", []) if isinstance(c, str)}
    central = {s.id for s in items.sentences if _norm(s.text) in claims}
    for row in (ledger.rows() if ledger else []):
        if row.data.get("central"):
            m = re.match(r"(?:classify|support):(s:\d+)$", row.obligation)
            if m:
                central.add(m.group(1))
    return central


def coverage(obligations: list[str], ledger: Ledger) -> dict:
    cats = {c: {"obligations": 0, "discharged": 0, "unresolved": [], "not_assessed": []} for c in CATEGORIES}
    for ob in obligations:
        c = cats[ob.split(":", 1)[0]]
        c["obligations"] += 1
        st = ledger.state(ob)
        if st == "ok":
            c["discharged"] += 1
            d = ledger.disposition(ob)
            if d.get("verdict") in UNRESOLVED_VERDICTS:
                c["unresolved"].append(ob)
        elif st == "conflict":
            c["unresolved"].append(ob)
            c["not_assessed"].append(ob)
        else:
            c["not_assessed"].append(ob)
    partial = any(c["not_assessed"] for c in cats.values())
    return {"categories": cats, "partial": partial,
            "remaining": [o for c in cats.values() for o in c["not_assessed"]]}


def scorecard_problems(scorecard: dict, ledger: Ledger, rubric: dict) -> dict:
    from .brief import rubric_sha

    refs = ledger.finding_refs()
    dangling, unsupported, unknown_dims = [], [], []
    for name, dim in (scorecard.get("dimensions") or {}).items():
        if name not in rubric["dimensions"]:
            unknown_dims.append(name)
        bad = [f for f in (dim or {}).get("finding_ids", []) if f not in refs]
        if bad:
            dangling += bad
            unsupported.append(name)
    return {"dangling": dangling, "unsupported_score": unsupported, "unknown_dimensions": unknown_dims,
            "rubric_mismatch": scorecard.get("rubric_sha") not in (None, rubric_sha())}


def ledger_to_json(led: Ledger) -> dict:
    return {"context_sha": led.context_sha, "truncated": led.truncated, "rejected": led.rejected,
            "conflicts": led.conflicts,
            "accepted": {ob: [r.__dict__ for r in rows] for ob, rows in led.accepted.items()}}


def ledger_from_json(d: dict) -> Ledger:
    return Ledger(context_sha=d["context_sha"], truncated=d.get("truncated", False),
                  rejected=d.get("rejected", []), conflicts=d.get("conflicts", {}),
                  accepted={ob: [Row(**r) for r in rows] for ob, rows in d.get("accepted", {}).items()})
