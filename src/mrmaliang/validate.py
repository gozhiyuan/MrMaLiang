"""Deterministic validation. Validators decide only the output contract (run success); bundle-dependent
problems make the deliverable *partial*, never failed, and are reported in the delivery report."""

from __future__ import annotations

import json
import re
from pathlib import Path

from malaclaw.jobs import Validation

from .items import inventory, parse_locator
from .sources import Bundle

PLACEHOLDERS = [r"\bTBD\b", r"\bTODO\b", r"\[citation needed\]", r"\bLorem ipsum\b", r"\bLorem\b"]
# Reporting a marker is not leaving one: "are a TODO", `# TODO: ...` and "TODO" (quoted) describe source code.
_REPORTED = re.compile(r"`[^`]*`|\"[^\"]*\"|“[^”]*”|\b(?:a|an|the|this|that|its|one|another)\s+(?:TODO|TBD)\b", re.I)
# A link to an internal anchor whose text carries its own number: the number is not computed, so it can be wrong.
HAND_NUMBERED = re.compile(r"\[((?:section|sec\.|§|table|tab\.|figure|fig\.|equation|eq\.|appendix)\s*\(?\d[^\]]*)\]"
                           r"\(#[^)\s]+\)", re.I)


def _read_json(p: Path):
    return json.loads(p.read_text())


def _manuscript_ok(out: Path, problems: list[str]) -> None:
    m = out / "manuscript.md"
    if not m.exists():
        problems.append("missing out/manuscript.md")
    elif not m.read_text(errors="replace").strip():
        problems.append("out/manuscript.md is empty")


def draft_validator(out_dir: Path) -> Validation:
    problems: list[str] = []
    _manuscript_ok(out_dir, problems)
    c = out_dir / "completion.json"
    try:
        data = _read_json(c)
        if not isinstance(data, dict) or not isinstance(data.get("title"), str) \
                or not isinstance(data.get("sections"), list):
            problems.append("completion.json must contain a string title and a sections list")
    except FileNotFoundError:
        problems.append("missing out/completion.json")
    except json.JSONDecodeError as e:
        problems.append(f"completion.json is not valid JSON: {e}")
    return Validation(ok=not problems, problems=problems)


def revise_validator(out_dir: Path) -> Validation:
    v = draft_validator(out_dir)
    if not (out_dir / "changes.md").exists():
        v.problems.append("missing out/changes.md")
        v.ok = False
    return v


def review_validator(out_dir: Path) -> Validation:
    r = out_dir / "review.md"
    ok = r.exists() and r.read_text(errors="replace").strip() != ""
    return Validation(ok=ok, problems=[] if ok else ["missing or empty out/review.md"])


def research_review_validator(out_dir: Path) -> Validation:
    problems = []
    ledger = out_dir / "review" / "ledger.jsonl"
    rows = 0
    if ledger.exists():
        for line in ledger.read_text(errors="replace").splitlines():
            try:
                json.loads(line)
                rows += 1
            except json.JSONDecodeError:
                pass
    if rows == 0:
        problems.append("review/ledger.jsonl has no parseable rows")
    if not (out_dir / "review" / "report.md").exists():
        problems.append("missing review/report.md")
    return Validation(ok=not problems, problems=problems)


def locator_problem(bundle: Bundle, key: str, loc: str | None) -> str | None:
    """None if the key exists and the locator is in range; otherwise a message."""
    if key not in bundle.keys():
        return f"unknown citation key @{key}"
    e = bundle.entry(key)
    if e.extraction == "failed":
        return f"cited source {key} has no text ({'; '.join(e.problems)})"
    p = parse_locator(loc)
    if p["kind"] == "none":
        return None
    if p["kind"] == "page":
        if e.pages is None:
            return f"page locator '{loc}' on non-paged source {key}"
        if not (1 <= p["start"] <= p["end"] <= e.pages):
            return f"locator '{loc}' out of range for {key} ({e.pages} pages)"
        return None
    if p["kind"] == "lines":
        if e.lines is None:
            return f"line locator '{loc}' on source {key} without lines"
        if not (1 <= p["start"] <= p["end"] <= e.lines):
            return f"locator '{loc}' out of range for {key} ({e.lines} lines)"
        return None
    if p["kind"] == "repo":
        if e.kind != "repo":
            return f"code locator '{loc}' on non-repository source {key}"
        n = bundle.repo_lines(p["path"])
        if n is None:
            return f"repository path {p['path']} not in pinned snapshot"
        if p["start"] is not None and not (1 <= p["start"] <= p["end"] <= n):
            return f"locator '{loc}' out of range for {p['path']} ({n} lines)"
        return None
    return f"unrecognised locator '{loc}' for {key}"


def manuscript_problems(out_dir: Path, bundle: Bundle) -> list[str]:
    md = (out_dir / "manuscript.md").read_text(errors="replace")
    it = inventory(md, out_dir)
    problems: list[str] = list(it.diagnostics)
    for c in it.citations:
        msg = locator_problem(bundle, c.key, c.locator)
        if msg:
            problems.append(f"{msg} ({c.id}, {c.sentence_id})")
    for s in it.sentences:
        text = _REPORTED.sub(" ", s.text)
        for pat in PLACEHOLDERS:
            m = re.search(pat, text)
            if m:
                problems.append(f"placeholder text '{m.group(0)}' in {s.id}")
                break
    for idx, sec in enumerate(it.sections):
        has_text = any(s.section == sec["id"] for s in it.sentences)
        nxt = it.sections[idx + 1] if idx + 1 < len(it.sections) else None
        has_child = nxt is not None and nxt["level"] > sec["level"]
        if not has_text and not has_child:
            problems.append(f"empty section {sec['id']}")
    for m in HAND_NUMBERED.finditer(md):
        line = md.count("\n", 0, m.start()) + 1
        problems.append(f"hand-numbered cross-reference '{m.group(0)}' at line {line}: label the target "
                        "({#sec:x}) and refer with @sec:x so the number is computed")
    if not it.citations:
        problems.append("manuscript has no citations")
    return problems
