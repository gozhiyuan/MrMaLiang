"""Versioned, immutable exports. Written to a temp dir and renamed into `exports/<run>/v<N>/`; never a model job."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import uuid
from pathlib import Path

from . import provenance, tools
from .checks import CheckResult
from .paths import StatePaths
from .sanitize import markdown_problems, neutralize_math, strip_raw
from .sources import Bundle
from .xref import AssetIndex, rewrite

UNQUALIFIED = "> Unqualified draft — not reviewed for scientific accuracy."
PARTIAL = "> Partial — see delivery-report.md."


def versions(home: StatePaths, run_id: str) -> list[Path]:
    root = home.exports / run_id
    if not root.exists():
        return []
    vs = [p for p in root.iterdir() if re.fullmatch(r"v\d+", p.name) and (p / "export.json").exists()]
    return sorted(vs, key=lambda p: int(p.name[1:]))


def current_version(home: StatePaths, run_id: str) -> Path | None:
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


def _copy_assets(out_dir: Path, checks_dir: Path, dest: Path, bundle: Bundle, home: StatePaths,
                 review_supported: frozenset = frozenset()) -> AssetIndex:
    """Author files go to assets-source/ as inactive evidence; only host-rendered outputs go to assets/."""
    from .assets import load_figure, load_table
    from .checks import asset_index

    atts = provenance.attestations(home)
    src_assets = out_dir / "assets"
    if src_assets.exists():
        shutil.copytree(src_assets, dest / "assets-source", dirs_exist_ok=True)
    statuses: dict[str, str] = {}
    for sub, loader in (("figures", load_figure), ("tables", load_table)):
        root = src_assets / sub
        for d in sorted(p for p in root.glob("*") if p.is_dir()) if root.exists() else []:
            a = loader(d)
            statuses[a.label] = provenance.data_status(d, bundle, attestations=atts,
                                                       review_supported=f"asset:{a.label}" in review_supported)["status"]
            rendered = Path(checks_dir) / "render" / f"fig-{d.name}"
            if sub == "figures" and a.ok:
                for f in ("figure.png", "figure.svg"):
                    if (rendered / f).exists():
                        (dest / "assets" / "figures" / d.name).mkdir(parents=True, exist_ok=True)
                        shutil.copyfile(rendered / f, dest / "assets" / "figures" / d.name / f)
    return asset_index(out_dir, Path(checks_dir) / "render",
                       suffix=lambda label: _suffix(statuses.get(label, "invalid")))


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
        status = r.status()
        lines.append(f"- {name}: {f'{len(fails)} failing' if status == 'fail' else status}")
        for k, v in list((r.blockers() | fails).items())[:20]:
            lines.append(f"  - {k}: {v['message']}")
    lines += ["", "## Formats", ""] + [f"- {k}: {v}" for k, v in formats.items()]
    lines += ["", "## Usage", ""] + _fmt_usage(usage)
    lines += ["", "## Next actions", "",
              "- Read the manuscript and check central claims yourself.",
              "- Optional: `maliang review <run>` (editorial) or `maliang research-review <run>` (scientific ledger).",
              "- Optional: `maliang revise <run> --request ...`."]
    return "\n".join(lines) + "\n"


def export_version(home: StatePaths, run_id: str, out_dir: Path, bundle: Bundle, usage: dict,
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
    body, doc_problems, xprobs = render_document(home, out_dir, bundle, Path(checks_dir), tmp)
    problems = list(problems) + doc_problems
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
        fmt_status[fmt] = _render_format(home, tmp, fmt, tools.probe_pandoc(home))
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


def render_document(home: StatePaths, out_dir: Path, bundle: Bundle, checks_dir: Path, dest: Path,
                    review_supported: frozenset = frozenset()) -> tuple[str, list[str], list[str]]:
    """Copy assets into `dest` and return the fully expanded, policy-checked Markdown body.

    Labels, captions and table cells are expanded first; the content policy then applies to the
    document the renderer actually consumes.
    """
    src_md = (out_dir / "manuscript.md").read_text(errors="replace")
    idx = _copy_assets(out_dir, checks_dir, dest, bundle, home, review_supported)
    return expand_document(src_md, idx, tools.probe_pandoc(home), dest)


def expand_document(src_md: str, idx: AssetIndex, pandoc: tools.Pandoc, dest: Path, *,
                    asset_problems: list[str] | None = None) -> tuple[str, list[str], list[str]]:
    """Expand `src_md` against the rendered assets in `idx` and apply the content policy, with `dest` as the
    root that images must stay inside. Returns the body, its problems and its cross-reference problems. With
    `asset_problems`, every referenced figure or table that is missing or unavailable is recorded there
    instead (standalone render); by default those stay among the other two lists, as natively."""
    problems: list[str] = []
    body, xprobs = rewrite(src_md, idx, asset_problems=asset_problems)
    found = markdown_problems(body, pandoc, root=dest)
    if found:
        problems += [f"content removed from rendering: {p}" for p in found]
        stripped = strip_raw(body, pandoc, root=dest)
        if stripped is None:  # Pandoc failed mid-rewrite: keep the body, say the policy was not applied
            problems.append(f"content policy not applied: {pandoc.blocked}")
        else:
            body = stripped
    neutral = neutralize_math(body)
    if neutral != body:
        problems.append("math with denied TeX commands rendered as verbatim code")
        body = neutral
    for label, entry in [(f"fig:{k}", v) for k, v in idx.figures.items()] + \
            [(f"tbl:{k}", v) for k, v in idx.tables.items()]:
        if "unavailable" in entry and (("{{figure:" if label.startswith("fig") else "{{table:")
                                       + label.split(":", 1)[1] + "}}") in src_md:
            (problems if asset_problems is None else asset_problems).append(
                f"asset {label} unavailable: {entry['unavailable']}")
    return body, problems, xprobs


def _title(vdir: Path) -> str:
    try:
        return json.loads((vdir / "completion.json").read_text()).get("title") or "Manuscript"
    except (FileNotFoundError, json.JSONDecodeError):
        return "Manuscript"


def _render_format(home: StatePaths | None, vdir: Path, fmt: str, pandoc: "tools.Pandoc | str | None", *,
                   engine: tuple[str, str] | None = None, citeproc: bool = True, env: dict | None = None,
                   offline: bool = False) -> str:
    """Render `vdir/manuscript.md` to `fmt`. Standalone callers pass an already probed PDF `engine`, may skip
    citeproc when they have no bibliography, may add to the TeX environment, and may keep the engine offline
    (Tectonic reads only its local cache); the defaults are native."""
    pandoc = tools.as_pandoc(pandoc)
    if not pandoc.ok:
        return f"error: {pandoc.blocked}"
    base = ["manuscript.md", *(["--citeproc", "--bibliography", "references.json"] if citeproc else []), "-s",
            "--metadata", f"pagetitle={_title(vdir)}"]
    if fmt == "html":
        r = pandoc.run(base + [pandoc.mathml_arg, "-o", "manuscript.html"], cwd=vdir, timeout=120)
    elif fmt == "pdf":
        engine = engine or tools.pdf_engine(home)
        if not engine:
            return "error: no frozen PDF engine (install xelatex or tectonic, run `maliang doctor`)"
        # Captions already carry the host's "Table n:"/"Figure n:" numbering (needed for HTML);
        # stop LaTeX from adding its own label a second time.
        (vdir / ".pdf-header.tex").write_text("\\usepackage{caption}\n\\captionsetup{labelformat=empty}\n")
        r = pandoc.run(base + tools.pdf_args(engine, offline) + ["--include-in-header=.pdf-header.tex", "-o", "manuscript.pdf"],
                       cwd=vdir, timeout=300, env={**tools.TEX_ENV, **(env or {})})
    else:
        return f"error: unknown format {fmt}"
    if r is None:
        return f"error: {pandoc.blocked}"
    out = vdir / f"manuscript.{fmt}"
    if not out.exists():
        return "error: " + r.stderr.decode(errors="replace")[-400:].strip()
    warn = r.stderr.decode(errors="replace").strip()
    return "ok" + (f" (warnings: {warn[:200]})" if warn else "")


def find_export(home: StatePaths, run_id: str, **match) -> Path | None:
    for v in reversed(versions(home, run_id)):
        meta = json.loads((v / "export.json").read_text())
        if all(meta.get(k) == val for k, val in match.items()):
            return v
    return None


def export_minimal(home: StatePaths, run_id: str, out_dir: Path, bundle: Bundle, usage: dict, problems: list[str],
                   label: str = "partial-draft", meta: dict | None = None) -> Path:
    """Last-resort delivery: the saved manuscript bytes, sources and a report, with no rendering."""
    root = home.exports / run_id
    root.mkdir(parents=True, exist_ok=True)
    tmp = root / f".tmp-{uuid.uuid4().hex}"
    tmp.mkdir()
    src_md = (out_dir / "manuscript.md").read_text(errors="replace")
    (tmp / "manuscript.source.md").write_text(src_md)
    (tmp / "manuscript.md").write_text(UNQUALIFIED + "\n" + PARTIAL + "\n\n" + src_md)
    rows = [f"- {e.key}: {Path(e.original_path).name} ({e.extraction})" for e in bundle.entries]
    (tmp / "sources.md").write_text("# Sources\n\n" + "\n".join(rows) + "\n")
    (tmp / "references.json").write_text(json.dumps(csl_references(bundle), indent=1))
    (tmp / "delivery-report.md").write_text("# Delivery report\n\n- manuscript **partial** (minimal export)\n\n"
                                            + "\n".join(f"- {p}" for p in problems) + "\n\n## Usage\n\n"
                                            + "\n".join(_fmt_usage(usage)) + "\n")
    n = max([int(p.name[1:]) for p in root.iterdir() if re.fullmatch(r"v\d+", p.name)] or [0]) + 1
    (tmp / "export.json").write_text(json.dumps({
        "run_id": run_id, "version": n, "label": label, "status": "partial",
        "manuscript_sha": hashlib.sha256(src_md.encode()).hexdigest(), "bundle_sha": bundle.sha(),
        "bundle_dir": str(bundle.dir), "formats": {"md": "ok"}, "problems": problems, "xref_problems": [],
        "minimal": True, **(meta or {})}, indent=1))
    final = root / f"v{n}"
    os.rename(tmp, final)
    return final
