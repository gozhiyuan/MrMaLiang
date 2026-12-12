"""Deterministic producers behind the standalone `prepare-sources` and `render` verbs.

Each producer writes into a fresh staging directory that the CLI publishes into `{out_dir}` only on a pass.
A producer's success is never a validation pass: the gates stay separate."""

from __future__ import annotations

import shutil
from pathlib import Path

from . import checks, export, render, tools
from .assets import load_figure, load_table
from .gate_report import InvalidInput, Report, Status
from .gates import _text
from .sources import PDF_EXT, TEXT_EXT, PreparationError, _expand, prepare_bundle

# Rendered PDFs carry no wall-clock date, so repeated renders can be byte-identical where the engine allows.
REPRODUCIBLE_TEX_ENV = {"SOURCE_DATE_EPOCH": "0", "FORCE_SOURCE_DATE": "1"}


def prepare_sources(report: Report, inputs: dict[str, Path], pandoc: tools.Pandoc | None, out: Path,
                    engine: tools.PdfEngine | None = None) -> None:
    root = inputs["sources"]
    files = _expand([root])
    if not files:
        kinds = ", ".join(sorted(TEXT_EXT | PDF_EXT))
        raise InvalidInput(f"No supported source files ({kinds}) under {root}")
    try:
        bundle = prepare_bundle(files, out, relative_to=root)
    except PreparationError as exc:
        for problem in exc.problems:
            report.finding("sources.extraction", problem, Status.FAIL)
        return
    for entry in bundle.entries:
        if entry.extraction == "ok":
            size = f"{entry.pages} pages" if entry.pages else f"{entry.lines} lines"
            report.finding("sources.extraction", f"{entry.original_path}: text extracted ({size}).",
                           source_ref=entry.key)
        else:
            problems = "; ".join(entry.problems) or "no usable text"
            report.warn("sources.extraction", f"{entry.original_path}: extraction {entry.extraction}: {problems}",
                        partial=True, source_ref=entry.key)
    report.finding("sources.bundle", f"Froze {len(bundle.entries)} sources with a content manifest.")


def _caption_suffix(assets_dir: Path):
    """Without a source bundle, data provenance cannot be audited: data assets are captioned as unaudited.
    Classification follows the asset kind: only conceptual figures and qualitative tables carry no data."""
    statuses = {}
    for sub, loader in (("figures", load_figure), ("tables", load_table)):
        for directory in sorted(p for p in (assets_dir / sub).glob("*") if p.is_dir()):
            asset = loader(directory)
            statuses[asset.label] = ("invalid" if not asset.ok else "unaudited" if asset.quantitative
                                     else "conceptual" if asset.kind == "figure" else "qualitative")
    return statuses, lambda label: export._suffix(statuses.get(label, "invalid"))


def _render_figures(report: Report, assets_dir: Path, scratch: Path, out: Path) -> None:
    for directory in sorted(p for p in (assets_dir / "figures").glob("*") if p.is_dir()):
        if not load_figure(directory).ok:
            continue  # the expanded document carries an unavailable placeholder and says why
        rendered = scratch / f"fig-{directory.name}"
        result = render.render_figure(directory, rendered, reproducible=True)
        for problem in result["problems"]:
            report.warn("render.figures", f"fig:{directory.name}: {problem}", partial=not result["ok"])
        if not result["ok"]:
            shutil.rmtree(rendered, ignore_errors=True)
            continue
        dest = out / "assets" / "figures" / directory.name
        dest.mkdir(parents=True, exist_ok=True)
        for name in ("figure.png", "figure.svg"):
            if (rendered / name).exists():
                shutil.copyfile(rendered / name, dest / name)
        report.finding("render.figures", f"fig:{directory.name} rendered.")


def _format(report: Report, check: str, pandoc: tools.Pandoc, result: str) -> bool:
    """Map one `_render_format` result. A Pandoc launch failure is blocked; a missing output is a failure."""
    if not pandoc.ok:
        report.finding(check, pandoc.blocked, Status.BLOCKED)
        return False
    name = f"manuscript.{check.removeprefix('render.')}"
    if result.startswith("error"):
        report.finding(check, result.removeprefix("error:").strip() or f"Pandoc did not write {name}", Status.FAIL)
        return False
    report.finding(check, f"Wrote {name}.")
    if result.startswith("ok (warnings: "):
        report.warn(check, f"Pandoc warnings: {result.removeprefix('ok (warnings: ').removesuffix(')')}")
    return True


def render_manuscript(report: Report, inputs: dict[str, Path], pandoc: tools.Pandoc, out: Path,
                      engine: tools.PdfEngine | None = None) -> None:
    src_md = _text(inputs["manuscript"])
    assets_dir = inputs["assets"]
    scratch = out / ".render"
    try:
        _render_figures(report, assets_dir, scratch, out)
        statuses, suffix = _caption_suffix(assets_dir)
        if any(status == "unaudited" for status in statuses.values()):
            report.finding("render.provenance", "render takes no source bundle, so data provenance is not audited "
                           "here: data figures and tables are captioned [unaudited data].")
        index = checks.asset_index(None, scratch, suffix, assets_dir=assets_dir)
        asset_problems: list[str] = []
        body, problems, xref_problems = export.expand_document(src_md, index, pandoc, out,
                                                               asset_problems=asset_problems)
    finally:
        shutil.rmtree(scratch, ignore_errors=True)
    if not pandoc.ok:
        report.finding("render.content", pandoc.blocked, Status.BLOCKED)
        return
    # Which list a problem is in decides delivery, never its wording. Missing or unavailable assets and
    # content-policy changes mean the rendered manuscript lacks planned content: partial. Routine
    # cross-reference warnings are advisory.
    for problem in problems:
        report.warn("render.content", problem, partial=True)
    for problem in asset_problems:
        report.warn("render.assets", problem, partial=True)
    for problem in xref_problems:
        report.warn("render.cross-references", problem)
    report.check("render.content", [], "The expanded manuscript was checked against the content policy.")
    # Citations stay as their keys: render takes no bundle, so there is no bibliography to resolve them with.
    (out / "manuscript.md").write_text(export.UNQUALIFIED + "\n\n" + body)
    if not _format(report, "render.html", pandoc, export._render_format(None, out, "html", pandoc, citeproc=False)):
        return
    if engine is None or not engine.ok:
        report.warn("render.pdf", f"No PDF engine found (probed {', '.join(tools.PDF_ENGINES)}); wrote HTML only. "
                    "The PDF was not produced.", partial=True)
        return
    try:
        # Offline: Tectonic reads only the bundle cache it already has, and never downloads.
        env = {**REPRODUCIBLE_TEX_ENV, **({"TECTONIC_CACHE_DIR": engine.cache} if engine.cache else {})}
        result = export._render_format(None, out, "pdf", pandoc, engine=(engine.name, engine.path),
                                       citeproc=False, env=env, offline=True)
    finally:
        (out / ".pdf-header.tex").unlink(missing_ok=True)
    _format(report, "render.pdf", pandoc, result)
