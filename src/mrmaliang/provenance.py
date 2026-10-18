"""Provenance statuses kept separate: declared metadata, user attestation, and host-checked evidence.
Metadata presence never promotes a status, and a host-detected mismatch is never overridden."""

from __future__ import annotations

import hashlib
import json
import re
import time
import urllib.request
from pathlib import Path

from malaclaw.home import Home

from .items import parse_locator
from .sources import Bundle, SourceEntry
from .validate import locator_problem

IDENTITY_OK = {"resolved", "attested", "pinned"}
AUDITED = {"evidence_checked", "review_checked", "attested"}
# evidence_checked: every row's values and labels co-located at its locator with declared units present.
# values_present: values found but association/units not established by the host (needs review/attestation).
NUM_RE = re.compile(r"(?<![\w.])-?\d{1,3}(?:,\d{3})+(?:\.\d+)?|(?<![\w.])-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?")


def is_audited(status: str) -> bool:
    return status in AUDITED


def _sha_files(*paths: Path) -> str:
    h = hashlib.sha256()
    for p in paths:
        h.update(p.name.encode())
        h.update(p.read_bytes() if p.exists() else b"<missing>")
    return h.hexdigest()


def _asset_id(asset_dir: Path) -> str:
    return ("fig:" if asset_dir.parent.name == "figures" else "tbl:") + asset_dir.name


def _locator_text(bundle: Bundle, key: str, loc: str | None) -> str | None:
    """Text at a locator, or None if the host cannot check this kind of locator."""
    e = bundle.entry(key)
    p = parse_locator(loc)
    if p["kind"] == "none":
        if e.kind == "repo":
            return None
        return bundle.text_path(key).read_text(errors="replace")
    if p["kind"] == "page":
        return "\n".join(bundle.page_text(key, n) for n in range(p["start"], p["end"] + 1))
    if p["kind"] == "lines":
        lines = bundle.text_path(key).read_text(errors="replace").splitlines()
        return "\n".join(lines[p["start"] - 1:p["end"]])
    if p["kind"] == "repo":
        lines = (bundle.dir / "repo" / p["path"]).read_text(errors="replace").splitlines()
        return "\n".join(lines[(p["start"] or 1) - 1:p["end"] or len(lines)])
    return None


def _numbers(text: str) -> list[float]:
    out = []
    for tok in NUM_RE.findall(text):
        try:
            out.append(float(tok.replace(",", "")))
        except ValueError:
            pass
    return out


def _found(value: float, numbers: list[float]) -> bool:
    return any(abs(n - value) <= 1e-9 * max(1.0, abs(value)) for n in numbers)


def attest(home: Home, kind: str, target: str, by: str, sha: str) -> None:
    rec = {"kind": kind, "target": target, "by": by, "sha": sha, "at": time.time()}
    with open(home.root / "attestations.jsonl", "a") as f:
        f.write(json.dumps(rec) + "\n")


def attestations(home: Home) -> dict:
    out: dict[str, dict] = {}
    p = home.root / "attestations.jsonl"
    if p.exists():
        for line in p.read_text().splitlines():
            try:
                r = json.loads(line)
            except json.JSONDecodeError:
                continue
            out.setdefault(f"{r['kind']}:{r['target']}", []).append(r)
    return out


def _attested(atts: dict | None, kind: str, target: str, sha: str) -> bool:
    return any(r["sha"] == sha for r in (atts or {}).get(f"{kind}:{target}", []))


def data_status(asset_dir: Path, bundle: Bundle, review_supported: bool = False,
                attestations: dict | None = None) -> dict:
    from .assets import load_figure, load_table

    asset_dir = Path(asset_dir)
    asset = (load_figure if asset_dir.parent.name == "figures" else load_table)(asset_dir)
    spec = asset.spec
    data = asset_dir / ("data.csv" if asset_dir.parent.name == "figures" else "table.csv")
    prov_path = asset_dir / "provenance.json"
    inputs_sha = _sha_files(data, prov_path, asset_dir / "spec.json")
    result = lambda status, problems: {"status": status, "problems": problems, "inputs_sha": inputs_sha}
    if not asset.ok:
        return result("invalid", asset.problems)
    if spec.get("kind") == "conceptual":
        return result("conceptual", [])
    if spec.get("qualitative"):
        return result("qualitative", [])
    if not prov_path.exists():
        return result("undeclared", ["no provenance.json"])
    prov, rows = asset.provenance or {}, asset.rows
    problems: list[str] = []
    covered: dict[int, dict] = {}
    for entry in prov.get("rows", []):
        if not isinstance(entry, dict):
            problems.append("provenance rows must be objects")
            continue
        key = entry.get("source_key")
        if key not in bundle.keys():
            problems.append(f"provenance cites unknown source {key!r}")
            continue
        loc = entry.get("locator")
        if parse_locator(loc)["kind"] != "other":
            msg = locator_problem(bundle, key, loc)
            if msg:
                problems.append(f"provenance locator: {msg}")
                continue
        sel = entry.get("rows", "all")
        if sel == "all":
            rng = range(len(rows))
        elif isinstance(sel, list) and len(sel) == 2 and all(isinstance(x, int) for x in sel):
            rng = range(sel[0], sel[1] + 1)
        else:
            problems.append(f"provenance rows selector {sel!r} must be 'all' or [first, last]")
            continue
        for i in rng:
            covered[i] = entry
    for i in range(len(rows)):
        if i not in covered:
            problems.append(f"row {i} has no provenance")
    if asset_dir.parent.name == "figures":
        for ax in ("x", "y"):
            if spec.get("kind") != "histogram" or ax == "y":
                if not (spec.get(ax) or {}).get("units"):
                    problems.append(f"{ax} axis has no units")
    else:
        for c in spec.get("columns", []):
            if c.get("kind") == "number" and not c.get("units"):
                problems.append(f"column {c['name']} has no units")
    if problems:
        return result("undeclared", problems)
    # Declared. The host checks that each row's values appear at its locator, on one line together with
    # the row's text labels, and that declared units appear there. This establishes co-location only,
    # never experimental correctness; anything weaker needs a context-bound review or an attestation.
    mismatches, unassociated, uncheckable = [], [], False
    for i, row in enumerate(rows):
        entry = covered[i]
        text = _locator_text(bundle, entry["source_key"], entry.get("locator"))
        if text is None:
            uncheckable = True
            continue
        nums = _numbers(text)
        numeric = {c: v for c, v in row.items() if isinstance(v, float)}
        col_units = _column_units(asset)
        missing = [c for c, v in numeric.items() if not _found(v, nums)]
        for c in missing:
            mismatches.append(f"row {i} {c}={numeric[c]:g} not found at {entry['source_key']} {entry.get('locator')}")
        if missing:
            continue
        labels = [str(v).strip() for v in row.values() if not isinstance(v, float) and str(v).strip()]
        candidates = [line for line in text.splitlines()
                      if all(_found(v, _numbers(line)) for v in numeric.values())
                      and all(re.search(r"(?<!\w)" + re.escape(lab) + r"(?!\w)", line, re.I) for lab in labels)]
        where = f"{entry['source_key']} {entry.get('locator')}"
        if not candidates:
            unassociated.append(f"row {i}: values and labels are not on the same line at {where}")
            continue
        # Units are checked on the row's own line, never against text cited for other rows.
        verdicts = [_line_units(line, numeric, col_units) for line in candidates]
        if "ok" in verdicts:
            continue
        conflict = next((v for v in verdicts if v.startswith("conflict:")), None)
        if conflict:
            mismatches.append(f"row {i}: unit mismatch at {where} ({conflict[9:]})")
        else:
            unassociated.append(f"row {i}: declared units not found on the row's line at {where}")
    if mismatches:
        return result("mismatch", mismatches)
    if not uncheckable and not unassociated:
        return result("evidence_checked", [])
    if _attested(attestations, "data", _asset_id(asset_dir), inputs_sha):
        return result("attested", [])
    if review_supported:
        return result("review_checked", [])
    if unassociated:
        return result("values_present", unassociated)
    return result("declared", ["locator cannot be checked by the host"])


KNOWN_UNITS = {"ns", "us", "µs", "ms", "s", "sec", "min", "h", "hr", "b", "kb", "mb", "gb", "tb", "kib", "mib",
               "gib", "%", "hz", "khz", "mhz", "ghz", "w", "kw"}


def _column_units(asset) -> dict[str, str]:
    units = {}
    if asset.kind == "figure":
        for ax in ("x", "y"):
            a = asset.spec.get(ax) or {}
            if isinstance(a, dict) and a.get("column") and isinstance(a.get("units"), str):
                units[a["column"]] = a["units"].strip()
    else:
        for c in asset.spec.get("columns", []):
            if c.get("kind") == "number" and isinstance(c.get("units"), str):
                units[c["name"]] = c["units"].strip()
    return {k: v for k, v in units.items() if v and v != "-"}


def _line_units(line: str, numeric: dict, col_units: dict) -> str:
    """'ok' if every numeric value's declared unit is on this line; 'conflict:<detail>' if a value is
    immediately followed by a different known unit; otherwise 'absent'."""
    status = "ok"
    for col, v in numeric.items():
        unit = col_units.get(col)
        if not unit:
            continue
        for m in re.finditer(r"(?<![\w.])(-?\d[\d,]*(?:\.\d+)?)\s*(%|[A-Za-zµ]+)?", line):
            try:
                n = float(m.group(1).replace(",", ""))
            except ValueError:
                continue
            tok = (m.group(2) or "")
            if _found(v, [n]) and tok.lower() in KNOWN_UNITS and tok.lower() != unit.lower():
                return f"conflict:{col}={v:g} declared {unit!r}, source says {tok!r}"
        if not re.search(r"(?<![A-Za-z])" + re.escape(unit) + r"(?![A-Za-z])", line):
            status = "absent"
    return status


def _resolutions(home: Home) -> dict:
    p = home.root / "resolutions.json"
    return json.loads(p.read_text()) if p.exists() else {}


def effective_identity(entry: SourceEntry, home: Home) -> str:
    if entry.identity == "pinned":
        return "pinned"
    if _attested(attestations(home), "source", entry.key, entry.sha256):
        return "attested"
    return _resolutions(home).get(entry.sha256, entry.identity)


def _norm(t: str) -> str:
    return re.sub(r"[^a-z0-9]", "", t.lower())


def _default_fetch(url: str) -> str:
    with urllib.request.urlopen(url, timeout=20) as r:  # opt-in network access only
        return r.read().decode()


def resolve_identifiers(bundle: Bundle, home: Home, fetch=_default_fetch) -> dict[str, str]:
    res = _resolutions(home)
    out: dict[str, str] = {}
    for e in bundle.entries:
        doi, arxiv = e.csl.get("DOI"), e.csl.get("arXiv")
        if not (doi or arxiv):
            continue
        try:
            if doi:
                msg = json.loads(fetch(f"https://api.crossref.org/works/{doi}"))["message"]
                title = (msg.get("title") or [""])[0]
                year = ((msg.get("issued") or {}).get("date-parts") or [[None]])[0][0]
            else:
                xml = fetch(f"http://export.arxiv.org/api/query?id_list={arxiv}")
                m = re.findall(r"<title>(.*?)</title>", xml, re.S)
                title = m[1] if len(m) > 1 else ""
                y = re.search(r"<published>(\d{4})", xml)
                year = int(y.group(1)) if y else None
        except Exception:
            out[e.key] = "unresolvable"
            res[e.sha256] = "unresolvable"
            continue
        want_year = ((e.csl.get("issued") or {}).get("date-parts") or [[None]])[0][0]
        ok = _norm(title) == _norm(e.csl.get("title", "")) and (want_year is None or year == want_year)
        out[e.key] = "resolved" if ok else "unresolvable"
        res[e.sha256] = out[e.key]
    (home.root / "resolutions.json").write_text(json.dumps(res, indent=1))
    return out
