"""Paper package bound to one manuscript version and its current assessment.

A package is reused only when its files verify and its identity (manuscript, assessment, tools,
policy) is unchanged. Rebuilds happen in a temporary directory; a previous package is kept as
package-prev-<n>. Formatting repairs never require a writing-model invocation.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import uuid
from pathlib import Path

from malaclaw import artifacts

from . import checks as checks_mod, provenance, tools
from .app import Settings
from .assessment import assess, version_dir
from .export import UNQUALIFIED, _render_format, render_document
from .sources import load_bundle

PACKAGE_POLICY = "2"


def to_bibtex(refs: list[dict]) -> str:
    out = []
    for r in refs:
        etype = {"article-journal": "article", "paper-conference": "inproceedings", "book": "book"}.get(
            r.get("type"), "misc")
        fields = {"title": r.get("title")}
        if r.get("author"):
            fields["author"] = " and ".join(
                a.get("literal") or f"{a.get('family', '')}, {a.get('given', '')}".strip(", ") for a in r["author"])
        if r.get("issued"):
            fields["year"] = r["issued"]["date-parts"][0][0]
        for k, bk in (("DOI", "doi"), ("URL", "url"), ("version", "version"), ("container-title", "journal")):
            if r.get(k):
                fields[bk] = r[k]
        body = ",\n".join(f"  {k} = {{{v}}}" for k, v in fields.items() if v)
        out.append(f"@{etype}{{{r['id']},\n{body}\n}}")
    return "\n\n".join(out) + "\n"


def _sha(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()


def _identity(meta: dict, rd: dict, home) -> str:
    tools_sha = _sha(home.tools_path) if home.tools_path.exists() else "-"
    return hashlib.sha256(json.dumps({"manuscript": meta["manuscript_sha"], "assessment": rd["assessment_id"],
                                      "tools": tools_sha, "policy": PACKAGE_POLICY}, sort_keys=True).encode()
                          ).hexdigest()


def _reusable(pkg: Path, ident: str) -> dict | None:
    try:
        result = json.loads((pkg / "result.json").read_text())
        manifest = json.loads((pkg / "package.json").read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return None
    if not result.get("ok") or result.get("identity") != ident:
        return None
    for rel, sha in manifest["files"].items():
        p = pkg / rel
        if not p.is_file() or _sha(p) != sha:
            return None
    return result


def build(s: Settings, run_id: str, version: int | None = None, force: bool = False) -> dict:
    v = version_dir(s, run_id, version)
    meta = json.loads((v / "export.json").read_text())
    rd = assess(s, run_id, meta["version"])
    if rd.get("integrity"):
        # Never reuse or build a package on top of inputs that fail verification.
        return {"ok": False, "problems": [f"input integrity: {p}" for p in rd["integrity"]], "formats": {},
                "readiness": rd, "identity": rd["assessment_id"], "dir": None, "reused": False}
    ident = _identity(meta, rd, s.home)
    if rd["asset_checks"]["status"] == "blocked":
        return {"ok": False, "problems": [rd["asset_checks"]["reason"]], "formats": {},
                "readiness": rd, "identity": ident, "dir": None, "reused": False}
    final = v / "package"
    if not force:
        reused = _reusable(final, ident)
        if reused is not None:
            return reused | {"dir": final, "reused": True}
    b = load_bundle(Path(meta["bundle_dir"]))
    out = artifacts.artifact_path(s.home, meta["artifact_sha"])
    cdir = Path(rd["checks_dir"])
    if not cdir.exists():
        checks_mod.run_checks(out, b, tools.probe_pandoc(s.home), dest=cdir, attestations=provenance.attestations(s.home),
                              review_supported=set(rd.get("review_supported", [])))
    tmp = v / f".pkg-{uuid.uuid4().hex}"
    tmp.mkdir()
    try:
        result = _build_into(s, tmp, v, meta, rd, b, out, cdir, ident)
    except BaseException:
        shutil.rmtree(tmp, ignore_errors=True)  # an interrupted rebuild leaves the prior package untouched
        raise
    if final.exists():
        n = 1 + max([int(p.name.rsplit("-", 1)[1]) for p in v.glob("package-prev-*")] or [0])
        os.rename(final, v / f"package-prev-{n}")
    os.rename(tmp, final)
    return result | {"dir": final, "reused": False}


def _build_into(s, tmp: Path, v: Path, meta: dict, rd: dict, b, out: Path, cdir: Path, ident: str) -> dict:
    body, problems, xprobs = render_document(s.home, out, b, cdir, tmp, frozenset(rd.get("review_supported", [])))
    (tmp / "manuscript.md").write_text(UNQUALIFIED + "\n\n" + body)
    for f in ("references.json", "manuscript.source.md", "sources.md", "completion.json"):
        if (v / f).exists():
            shutil.copyfile(v / f, tmp / f)
    if (v / "review").exists():
        shutil.copytree(v / "review", tmp / "review")
    (tmp / "refs.bib").write_text(to_bibtex(json.loads((tmp / "references.json").read_text())))
    problems = [p for p in problems] + [p for p in xprobs if not p.startswith("unreferenced")]
    for img in re.findall(r"!\[[^\]]*\]\(([^)\s]+)\)", body):
        if not (tmp / img).exists():
            problems.append(f"missing asset file {img}")
    formats = {fmt: _render_format(s.home, tmp, fmt, tools.probe_pandoc(s.home)) for fmt in ("html", "pdf")}
    for fmt, st in formats.items():
        if not st.startswith("ok"):
            problems.append(f"{fmt} build failed: {st}")
        elif "citation" in st.lower() and "warnings" in st.lower():
            problems.append(f"{fmt}: citeproc warnings: {st}")
    ok = not problems
    readiness = dict(rd)
    readiness["package_build"] = {"pass": ok, "reason": "ok" if ok else "build problems", "items": problems}
    readiness["submission_ready"] = bool(rd.get("research_ready")) and ok
    (tmp / "readiness.json").write_text(json.dumps(readiness, indent=1))
    lines = ["# Build report", "", f"- manuscript sha: `{meta['manuscript_sha']}`",
             f"- assessment: `{rd['assessment_id'][:16]}`", ""]
    lines += [f"- {k}: {st}" for k, st in formats.items()]
    lines += ["", "## Problems", ""] + ([f"- {p}" for p in problems] or ["- none"])
    lines += ["", "## Readiness", "", f"- research_ready: {readiness.get('research_ready')}",
              f"- submission_ready: {readiness['submission_ready']}",
              "- A successful build is not scientific approval. Human review of central claims remains required."]
    (tmp / "build-report.md").write_text("\n".join(lines) + "\n")
    files = {str(p.relative_to(tmp)): _sha(p) for p in sorted(tmp.rglob("*")) if p.is_file()}
    (tmp / "package.json").write_text(json.dumps({"manuscript_sha": meta["manuscript_sha"], "version": meta["version"],
                                                  "identity": ident, "files": files}, indent=1))
    result = {"ok": ok, "problems": problems, "formats": formats, "readiness": readiness, "identity": ident}
    (tmp / "result.json").write_text(json.dumps(result, indent=1))
    return result
