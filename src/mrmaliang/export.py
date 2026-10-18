"""Versioned, immutable exports. Written to a temp dir and renamed into `exports/<run>/v<N>/`; never a model job."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import uuid
from pathlib import Path

from malaclaw.home import Home

from . import bounded, provenance, tools
from .checks import CheckResult
from .sanitize import markdown_problems, neutralize_math, strip_raw
from .sources import Bundle
from .xref import AssetIndex, rewrite

UNQUALIFIED = "> Unqualified draft — not reviewed for scientific accuracy."
PARTIAL = "> Partial — see delivery-report.md."


def versions(home: Home, run_id: str) -> list[Path]:
    root = home.exports / run_id
    if not root.exists():
        return []
    vs = [p for p in root.iterdir() if re.fullmatch(r"v\d+", p.name) and (p / "export.json").exists()]
    return sorted(vs, key=lambda p: int(p.name[1:]))


def current_version(home: Home, run_id: str) -> Path | None:
    vs = versions(home, run_id)
    return vs[-1] if vs else None


def csl_references(bundle: Bundle) -> list[dict]:
    refs = []
    for e in bundle.entries:
        ref = {"id": e.key, "type": e.csl.get("type", "article" if e.kind != "repo" else "software"),
               "title": e.csl.get("title", e.title)}
        for k in ("author", "issued", "DOI", "URL", "container-title"):
            if e.csl.get(k):
                ref[k] = e.csl[k]
        if e.kind == "repo":
            ref["version"] = e.csl.get("commit")
        if ref["type"] not in ("article-journal", "book", "software", "report", "webpage", "article", "chapter",
                               "paper-conference", "thesis"):
            ref["type"] = {"inproceedings": "paper-conference", "misc": "article"}.get(ref["type"], "article")
        refs.append(ref)
    return refs


def _suffix(status: str) -> str:
    return {"conceptual": " [conceptual]", "qualitative": " [qualitative]"}.get(
        status, "" if provenance.is_audited(status) else " [unaudited data]")


def _copy_assets(out_dir: Path, checks_dir: Path, dest: Path, bundle: Bundle, home: Home) -> AssetIndex:
    idx = AssetIndex()
    atts = provenance.attestations(home)
    src_assets = out_dir / "assets"
    if src_assets.exists():
        shutil.copytree(src_assets, dest / "assets", dirs_exist_ok=True)
    for d in sorted((src_assets / "figures").glob("*")) if (src_assets / "figures").exists() else []:
        spec = json.loads((d / "spec.json").read_text()) if (d / "spec.json").exists() else {}
        target = dest / "assets" / "figures" / d.name
        rendered = checks_dir / "render" / f"fig-{d.name}"
        for f in ("figure.png", "figure.svg"):
            if (rendered / f).exists():
                shutil.copy2(rendered / f, target / f)
        img = "figure.png" if (target / "figure.png").exists() else "figure.svg"
        st = provenance.data_status(d, bundle, attestations=atts)["status"]
        idx.figures[d.name] = {"caption": spec.get("caption", "") + _suffix(st),
                               "image": f"assets/figures/{d.name}/{img}"}
    from .render import render_table

    for d in sorted((src_assets / "tables").glob("*")) if (src_assets / "tables").exists() else []:
        spec = json.loads((d / "spec.json").read_text()) if (d / "spec.json").exists() else {}
        st = provenance.data_status(d, bundle, attestations=atts)["status"]
        idx.tables[d.name] = {"caption": spec.get("caption", "") + _suffix(st),
                              "markdown": render_table(d)["markdown"]}
    return idx


def _fmt_usage(usage: dict) -> list[str]:
    lines = []
    for k, u in usage.items():
        lines.append(f"- {k}: {u['value']}" + ("" if u["known"] else " (unknown — provider did not confirm)"))
    return lines or ["- none recorded"]


def _report(status: str, problems: list[str], bundle: Bundle, usage: dict, checks: dict[str, CheckResult],
            formats: dict, label: str) -> str:
    lines = [f"# Delivery report", "", f"- Deliverable: **{label}**, manuscript **{status}**",
             "- This is an unqualified draft: no scientific review is implied by delivery.", ""]
    lines += ["## Manuscript problems", ""] + ([f"- {p}" for p in problems] or ["- none found by plain-code validation"])
    failed = [e for e in bundle.entries if e.extraction != "ok"]
    lines += ["", "## Sources not fully available", ""] + (
        [f"- {e.key} ({e.title}): {e.extraction} — {'; '.join(e.problems)}" for e in failed] or ["- none"])
    lines += ["", "## Plain-code checks", ""]
    for name, r in checks.items():
        fails = r.failures()
        lines.append(f"- {name}: {'pass' if not fails else f'{len(fails)} failing'}")
        for k, v in list(fails.items())[:20]:
            lines.append(f"  - {k}: {v['message']}")
    lines += ["", "## Formats", ""] + [f"- {k}: {v}" for k, v in formats.items()]
    lines += ["", "## Usage", ""] + _fmt_usage(usage)
    lines += ["", "## Next actions", "",
              "- Read the manuscript and check central claims yourself.",
              "- Optional: `maliang review <run>` (editorial) or `maliang research-review <run>` (scientific ledger).",
              "- Optional: `maliang revise <run> --request ...`."]
    return "\n".join(lines) + "\n"


def export_version(home: Home, run_id: str, out_dir: Path, bundle: Bundle, usage: dict,
                   checks: dict[str, CheckResult], checks_dir: Path, problems: list[str],
                   formats=("md",), label: str = "draft", meta: dict | None = None) -> Path:
    root = home.exports / run_id
    root.mkdir(parents=True, exist_ok=True)
    tmp = root / f".tmp-{uuid.uuid4().hex}"
    tmp.mkdir()
    src_md = (out_dir / "manuscript.md").read_text(errors="replace")
    (tmp / "manuscript.source.md").write_text(src_md)
    for extra in ("completion.json", "changes.md"):
        if (out_dir / extra).exists():
            shutil.copy2(out_dir / extra, tmp / extra)
    idx = _copy_assets(out_dir, Path(checks_dir), tmp, bundle, home)
    pandoc = tools.pandoc(home)
    body = src_md
    problems = list(problems)
    if pandoc and markdown_problems(body, pandoc):
        problems += [f"content removed from rendering: {p}" for p in markdown_problems(body, pandoc)]
        body = strip_raw(body, pandoc)
    neutral = neutralize_math(body)
    if neutral != body:
        problems.append("math with denied TeX commands rendered as verbatim code")
        body = neutral
    body, xprobs = rewrite(body, idx)
    status = "partial" if problems else "complete"
    header = UNQUALIFIED + ("\n" + PARTIAL if status == "partial" else "")
    (tmp / "manuscript.md").write_text(header + "\n\n" + body)
    (tmp / "references.json").write_text(json.dumps(csl_references(bundle), indent=1))
    rows = ["| key | file | sha256 | extraction | identity |", "|---|---|---|---|---|"]
    for e in bundle.entries:
        rows.append(f"| {e.key} | {Path(e.original_path).name} | {e.sha256[:16]}… | {e.extraction} | "
                    f"{provenance.effective_identity(e, home)} |")
    (tmp / "sources.md").write_text("# Sources\n\n" + "\n".join(rows) + "\n")
    if Path(checks_dir).exists():
        shutil.copytree(checks_dir, tmp / "checks", ignore=shutil.ignore_patterns("render"))
    fmt_status = {"md": "ok"}
    for fmt in formats:
        if fmt == "md":
            continue
        fmt_status[fmt] = _render_format(home, tmp, fmt, pandoc)
    manuscript_sha = hashlib.sha256((tmp / "manuscript.source.md").read_bytes()).hexdigest()
    (tmp / "delivery-report.md").write_text(_report(status, problems, bundle, usage, checks, fmt_status, label))
    n = max([int(p.name[1:]) for p in root.iterdir() if re.fullmatch(r"v\d+", p.name)] or [0]) + 1
    (tmp / "export.json").write_text(json.dumps({
        "run_id": run_id, "version": n, "label": label, "status": status, "manuscript_sha": manuscript_sha,
        "bundle_sha": bundle.sha(), "bundle_dir": str(bundle.dir), "formats": fmt_status,
        "problems": problems, "xref_problems": xprobs, **(meta or {})}, indent=1))
    final = root / f"v{n}"
    os.rename(tmp, final)
    return final


def _title(vdir: Path) -> str:
    try:
        return json.loads((vdir / "completion.json").read_text()).get("title") or "Manuscript"
    except (FileNotFoundError, json.JSONDecodeError):
        return "Manuscript"


def _render_format(home: Home, vdir: Path, fmt: str, pandoc: str | None) -> str:
    if not pandoc:
        return "error: pandoc not frozen (run `maliang doctor`)"
    base = [pandoc, "manuscript.md", "--citeproc", "--bibliography", "references.json", "-s",
            "--metadata", f"pagetitle={_title(vdir)}"]
    try:
        if fmt == "html":
            r = bounded.run(base + ["--mathml", "-o", "manuscript.html"], cwd=vdir, timeout=120)
        elif fmt == "pdf":
            engine = tools.pdf_engine(home)
            if not engine:
                return "error: no frozen PDF engine (install xelatex or tectonic, run `maliang doctor`)"
            r = bounded.run(base + tools.pdf_args(engine) + ["-o", "manuscript.pdf"], cwd=vdir, timeout=300,
                            env=tools.TEX_ENV)
        else:
            return f"error: unknown format {fmt}"
    except bounded.BoundedTimeout as e:
        return f"error: {e}"
    out = vdir / f"manuscript.{fmt}"
    if r.returncode != 0 or not out.exists():
        return "error: " + r.stderr.decode(errors="replace")[-400:].strip()
    warn = r.stderr.decode(errors="replace").strip()
    return "ok" + (f" (warnings: {warn[:200]})" if warn else "")


def find_export(home: Home, run_id: str, **match) -> Path | None:
    for v in reversed(versions(home, run_id)):
        meta = json.loads((v / "export.json").read_text())
        if all(meta.get(k) == val for k, val in match.items()):
            return v
    return None
