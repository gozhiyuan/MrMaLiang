"""Paper package: every file bound to one manuscript snapshot; a PDF failure never removes the rest."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import uuid
from pathlib import Path

from . import export, readiness, research
from .app import Settings, _current
from .export import _render_format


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


def build(s: Settings, run_id: str, version: int | None = None) -> dict:
    v = (s.home.exports / run_id / f"v{version}") if version else _current(s, run_id)[0]
    final = v / "package"
    if (final / "package.json").exists():
        return json.loads((final / "result.json").read_text()) | {"dir": final}
    meta = json.loads((v / "export.json").read_text())
    tmp = v / f".pkg-{uuid.uuid4().hex}"
    tmp.mkdir()
    for f in ("manuscript.md", "references.json", "manuscript.source.md", "sources.md", "completion.json"):
        if not (v / f).exists():
            continue
        shutil.copyfile(v / f, tmp / f)
    if (v / "assets").exists():
        shutil.copytree(v / "assets", tmp / "assets")
        for dp, _ds, fs in os.walk(tmp / "assets"):
            for f in fs:
                os.chmod(Path(dp) / f, 0o644)
    if (v / "review").exists():
        shutil.copytree(v / "review", tmp / "review")
    (tmp / "refs.bib").write_text(to_bibtex(json.loads((tmp / "references.json").read_text())))
    problems: list[str] = []
    problems += [p for p in meta.get("xref_problems", []) if not p.startswith("unreferenced")]
    md = (tmp / "manuscript.md").read_text()
    for img in re.findall(r"!\[[^\]]*\]\(([^)\s]+)\)", md):
        if not (tmp / img).exists():
            problems.append(f"missing asset file {img}")
    formats = {fmt: _render_format(s.home, tmp, fmt, __import__("mrmaliang.tools", fromlist=["pandoc"]).pandoc(s.home))
               for fmt in ("html", "pdf")}
    for fmt, st in formats.items():
        if not st.startswith("ok"):
            problems.append(f"{fmt} build failed: {st}")
        elif "citation" in st.lower() and "warnings" in st.lower():
            problems.append(f"{fmt}: citeproc warnings: {st}")
    pkg = {"ok": not problems, "problems": problems}
    base = None
    if (v / "review" / "readiness.json").exists():
        base = json.loads((v / "review" / "readiness.json").read_text())
    else:
        base = research.current_readiness(s, run_id)
    rd = dict(base)
    rd["package_build"] = {"pass": pkg["ok"], "reason": "ok" if pkg["ok"] else "build problems", "items": problems}
    rd["submission_ready"] = bool(rd.get("research_ready")) and pkg["ok"]
    (tmp / "readiness.json").write_text(json.dumps(rd, indent=1))
    lines = ["# Build report", "", f"- manuscript sha: `{meta['manuscript_sha']}`", ""]
    lines += [f"- {k}: {st}" for k, st in formats.items()]
    lines += ["", "## Problems", ""] + ([f"- {p}" for p in problems] or ["- none"])
    lines += ["", "## Readiness", "", f"- research_ready: {rd.get('research_ready')}",
              f"- submission_ready: {rd['submission_ready']}",
              "- A successful build is not scientific approval. Human review of central claims remains required."]
    (tmp / "build-report.md").write_text("\n".join(lines) + "\n")
    files = {str(p.relative_to(tmp)): _sha(p) for p in sorted(tmp.rglob("*")) if p.is_file()}
    (tmp / "package.json").write_text(json.dumps({"manuscript_sha": meta["manuscript_sha"], "version": meta["version"],
                                                  "files": files}, indent=1))
    result = {"ok": pkg["ok"], "problems": problems, "formats": formats, "readiness": rd}
    (tmp / "result.json").write_text(json.dumps(result, indent=1))
    os.rename(tmp, final)
    return result | {"dir": final}
