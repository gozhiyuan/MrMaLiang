"""Deterministic checks behind the standalone gate verbs."""

from __future__ import annotations

import json
import re
from importlib.metadata import version
from pathlib import Path

from jsonschema import Draft202012Validator

from . import assets, readiness, render, review, sanitize, tools, validate, xref
from .checks import CheckResult, equation_tex
from .contract import report_schema_path
from .digests import directory_sha256, file_sha256
from .gate_report import InvalidInput, Report, Status, digest_rows, input_files
from .items import inventory
from .locators import pdf_pages
from .paths import LocalPaths
from .sources import MANIFEST, Bundle, load_bundle

SHA256 = re.compile(r"[0-9a-f]{64}")
# The gate reports validate-readiness reads from <project>/reports/, with the inputs each one covers.
READINESS_PREREQUISITES = {"validate-bundle": ("bundle",), "validate-manuscript": ("manuscript", "bundle"),
                           "validate-claims": ("manuscript", "claims", "bundle"),
                           "validate-assets": ("manuscript", "assets")}
SOURCE_KEY = re.compile(r"[A-Za-z0-9_-]+")


def _text(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8")
    except (OSError, UnicodeError) as exc:
        raise InvalidInput(f"Cannot read {path}: {exc}") from exc


def _json_object(path: Path) -> dict:
    try:
        value = json.loads(_text(path))
    except (ValueError, RecursionError) as exc:
        raise InvalidInput(f"Invalid JSON in {path}: {exc}") from exc
    if not isinstance(value, dict):
        raise InvalidInput(f"Expected a JSON object in {path}")
    return value


def _bundle(path: Path) -> Bundle:
    try:
        bundle = load_bundle(path)
    except (OSError, ValueError, TypeError, RecursionError) as exc:
        raise InvalidInput(f"Cannot read bundle inventory at {path / 'inventory.json'}: {exc}") from exc
    for entry in bundle.entries:
        if not isinstance(entry.key, str) or not SOURCE_KEY.fullmatch(entry.key):
            raise InvalidInput("Bundle inventory contains an invalid source key")
        if (not all(isinstance(field, str) for field in (entry.kind, entry.extraction, entry.sha256,
                                                         entry.original_path, entry.identity))
                or any(n is not None and type(n) is not int for n in (entry.pages, entry.lines))):
            raise InvalidInput(f"Bundle inventory contains invalid fields for @{entry.key}")
    manifest = path / MANIFEST
    if manifest.exists() and not all(isinstance(sha, str) and SHA256.fullmatch(sha)
                                     for sha in _json_object(manifest).values()):
        raise InvalidInput(f"Expected SHA-256 digests in {manifest}")
    return bundle


def validate_bundle(report: Report, inputs: dict[str, Path], pandoc: tools.Pandoc | None) -> None:
    bundle = _bundle(inputs["bundle"])
    problems = bundle.verify()
    report.check("bundle.integrity", problems, "Stored files match the frozen bundle manifest.")
    if problems:
        return
    keys = [entry.key for entry in bundle.entries]
    members = {row["path"]: row["sha256"] for row in report.inputs}
    report.check("bundle.inventory", ["Bundle has no sources"] if not keys else
                 ["Bundle contains duplicate source keys"] if len(set(keys)) != len(keys) else [],
                 "The bundle inventory contains distinct source keys.")
    for entry in bundle.entries:
        problems = []
        if not SHA256.fullmatch(entry.sha256):
            problems.append("No valid source digest")
        if entry.kind == "repo":
            if not any(path.startswith("repo/") for path in members):
                problems.append("No files in the repository snapshot")
        elif entry.kind in {"document", "pdf", "empirical"}:
            suffix = Path(entry.original_path).suffix.lower() if entry.kind != "empirical" else ".csv"
            if members.get(f"files/{entry.key}{suffix}") != entry.sha256:
                problems.append("Stored source does not match its inventory digest")
            path = bundle.text_path(entry.key)
            text = _text(path) if path.relative_to(bundle.dir).as_posix() in members else ""
            if entry.extraction not in {"ok", "partial"} or not text.strip():
                problems.append("No usable extracted text")
            elif entry.kind == "pdf":
                try:
                    if not entry.pages or not any(page.strip() for page in pdf_pages(text, entry.pages).values()):
                        problems.append("No usable page locators")
                except ValueError as exc:
                    problems.append(str(exc))
            elif entry.lines != len(text.splitlines()):
                problems.append("Recorded line count does not match extracted text")
        else:
            problems.append(f"Unknown source kind {entry.kind!r}")
        for message in problems or ["Source has a digest and usable locator scheme."]:
            report.finding("bundle.source", message, Status.FAIL if problems else Status.PASS,
                           source_ref=entry.key)


def validate_manuscript(report: Report, inputs: dict[str, Path], pandoc: tools.Pandoc) -> None:
    md = _text(inputs["manuscript"])
    bundle = _bundle(inputs["bundle"])
    report.check("manuscript.structure-and-citations", validate.manuscript_text_problems(md, inventory(md), bundle),
                 "Manuscript structure, citations and locators passed.")
    _, problems = xref.rewrite(md, xref.AssetIndex())
    report.check("manuscript.cross-references", [p for p in problems if p.startswith("undefined reference")],
                 "Manuscript labels resolve.")
    content = sanitize.markdown_problems(md, pandoc)
    if content is None:
        report.tools["pandoc"] = None
        report.finding("manuscript.content", pandoc.blocked, Status.BLOCKED)
    else:
        for label, tex in equation_tex(md).items():
            denied = sanitize.math_problems(tex)
            if denied:
                content.append(f"Denied TeX in {label}: {' '.join(denied)}")
        report.check("manuscript.content", content, "Markdown and TeX passed the content policy.")


def _claims(path: Path, md: str, bundle: Bundle) -> tuple[review.Ledger, list[str]]:
    items = inventory(md)
    base = review.base_obligations(items, None)
    # The standalone ledger is the same JSONL format emitted by the native reviewer.
    try:
        ledger = review.parse_ledger(path, "claims", "", set(base), items, bundle)
    except (OSError, UnicodeError) as exc:
        raise InvalidInput(f"Cannot read claims ledger at {path}: {exc}") from exc
    if ledger.truncated or any(row["reason"] == "unparseable" for row in ledger.rejected):
        raise InvalidInput(f"Claims ledger at {path} must contain one JSON object per nonempty line")
    return ledger, review.derived_obligations(base, ledger)


def validate_claims(report: Report, inputs: dict[str, Path], pandoc: tools.Pandoc | None) -> None:
    md = _text(inputs["manuscript"])
    ledger, obligations = _claims(inputs["claims"], md, _bundle(inputs["bundle"]))
    report.check("claims.coverage", [] if obligations else ["Manuscript has no reviewable statements"],
                 "Manuscript statements have review obligations.")
    for rejection in ledger.rejected:
        report.finding("claims.ledger", f"{rejection['row_id']}: {rejection['reason']}", Status.FAIL,
                       claim_ref=rejection.get("obligation"))
    for obligation in obligations:
        state = ledger.state(obligation)
        row = ledger.disposition(obligation)
        if state != "ok":
            report.finding("claims.coverage", f"{obligation}: {state}", Status.FAIL, claim_ref=obligation)
        elif (not obligation.startswith("classify:") and row["verdict"] != "supported") or row.get(
                "severity") in {"critical", "major"}:
            report.finding("claims.supported-verdict", f"{obligation}: a supported verdict is required",
                           Status.FAIL, claim_ref=obligation)
        else:
            evidence = row.get("evidence") or []
            if not evidence:
                report.finding("claims.coverage", f"{obligation} is classified.", claim_ref=obligation)
            for item in evidence:
                report.finding("claims.supported-verdict", f"{obligation} has resolvable evidence.",
                               claim_ref=obligation, source_ref=f"{item['source_key']}, {item['locator']}")


def _figure_problems(asset: assets.Asset) -> list[str]:
    if asset.spec["kind"] == "conceptual":
        try:
            sanitize.clean_svg(_text(asset.dir / "figure.svg"))
        except sanitize.SvgRejected as exc:
            return [str(exc)]
        return []
    try:
        rows = render.apply_transforms(asset.rows, asset.spec.get("transformations", []))
        problems = render.figure_spec_problems(asset.spec, rows)
    except (render.SpecError, KeyError, ValueError, TypeError, ZeroDivisionError) as exc:
        return [f"Transformation failed: {exc}"]
    if not problems and (problem := render.figure_draw_problem(asset.dir)):
        problems.append(problem)
    return problems


def _render_digest_problems(asset: assets.Asset) -> list[str]:
    path = asset.dir / "render.json"
    if not path.exists():
        return []
    record = _json_object(path)
    if asset.kind == "figure" and asset.spec.get("kind") == "conceptual":
        expected = {"data_sha": None, "spec_sha": "spec.json", "output_sha": "figure.svg"}
    elif asset.kind == "figure":
        expected = {"data_sha": "data.csv", "spec_sha": "spec.json", "output_sha": "figure.png"}
    else:
        expected = {"data_sha": "table.csv", "spec_sha": "spec.json"}
    problems = []
    for key, name in expected.items():
        file = asset.dir / name if name else None
        actual = "" if file is None else file_sha256(file) if file.is_file() else None
        if actual is None or record.get(key) != actual:
            problems.append(f"Recorded {key} does not match {name or 'the absent data file'}")
    return problems


def validate_assets(report: Report, inputs: dict[str, Path], pandoc: tools.Pandoc | None) -> None:
    md = _text(inputs["manuscript"])
    it = inventory(md)
    index = xref.AssetIndex()
    problems = []
    for kind, loader, entries, referenced in (("figures", assets.load_figure, index.figures, it.figures),
                                              ("tables", assets.load_table, index.tables, it.tables)):
        for directory in sorted(p for p in (inputs["assets"] / kind).glob("*") if p.is_dir()):
            for name in ("spec.json", "provenance.json"):
                if (directory / name).is_file():
                    _json_object(directory / name)
            asset = loader(directory)
            findings = list(asset.problems)
            if asset.ok:
                findings = (_figure_problems(asset) if kind == "figures" else render.render_table(directory)["problems"])
                findings.extend(_render_digest_problems(asset))
            if directory.name not in referenced:
                findings.append("Asset is not declared in the manuscript")
            problems.extend(f"{asset.label}: {finding}" for finding in findings)
            entries[directory.name] = {"unavailable": "validation only"}
    _, references = xref.rewrite(md, index)
    problems.extend(p for p in references if p.startswith(("missing figure", "missing table", "unreferenced: fig:",
                                                          "unreferenced: tbl:", "undefined reference @fig:",
                                                          "undefined reference @tbl:")))
    report.check("assets.validation", problems, "Figure and table references, data, and recorded digests passed.")


def validate_readiness(report: Report, inputs: dict[str, Path], pandoc: tools.Pandoc | None) -> None:
    project = inputs["project"]
    paths = {"manuscript": project / "manuscript.md", "bundle": project / "bundle",
             "claims": project / "claims.jsonl", "assets": project / "assets"}
    schema = Draft202012Validator(_json_object(report_schema_path()))
    validator_version = version("mrmaliang")
    schema_major = report.schema_version.partition(".")[0]
    current = {}
    for name, path in paths.items():
        kind = "directory" if name in {"bundle", "assets"} else "file"
        current[name] = input_files(path, kind)
    for verb, names in READINESS_PREREQUISITES.items():
        check = f"readiness.{verb}"
        path = project / "reports" / f"{verb}.json"
        if not path.exists():
            report.finding(check, f"Missing gate report reports/{path.name}", Status.FAIL)
            continue
        previous = _json_object(path)
        if previous.get("validator") != "mrmaliang" or previous.get("operation") != f"mrmaliang.{verb}":
            raise InvalidInput(f"Invalid gate report reports/{path.name}")
        previous_schema = previous.get("schema_version")
        # The schema only accepts its own major. Recognize other majors as stale evidence before validation.
        if (isinstance(previous_schema, str) and re.fullmatch(r"(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)", previous_schema)
                and previous_schema.partition(".")[0] != schema_major):
            report.finding(check, f"Stale gate report reports/{path.name}: incompatible schema major "
                           f"({previous_schema}; expected {schema_major}.x)", Status.FAIL)
            continue
        if not schema.is_valid(previous):
            raise InvalidInput(f"Invalid gate report reports/{path.name}")
        if previous["status"] == "pass":
            if previous["version"] != validator_version:
                report.finding(check, f"Stale gate report reports/{path.name}: mrmaliang version "
                               f"{previous['version']} differs from {validator_version}", Status.FAIL)
                continue
            if verb == "validate-manuscript" and previous["tools"].get("pandoc") != report.tools["pandoc"]:
                report.finding(check, f"Stale gate report reports/{path.name}: recorded Pandoc version "
                               f"{previous['tools'].get('pandoc')!r} differs from {report.tools['pandoc']}", Status.FAIL)
                continue
        expected = [row for name in names for row in digest_rows(name, current[name])]
        expected_dirs = [row for name in names if name in {"bundle", "assets"}
                         for row in digest_rows(name, {".": directory_sha256(current[name])})]
        actual = [{k: row[k] for k in ("name", "path", "sha256")} for row in previous["inputs"]]
        sort_key = lambda row: (row["name"], row["path"], row["sha256"])
        if (sorted(actual, key=sort_key) != sorted(expected, key=sort_key)
                or ("directory_digests" in previous and previous["directory_digests"] != expected_dirs)):
            report.finding(check, f"Stale gate report reports/{path.name}", Status.FAIL)
        elif previous["status"] != "pass":
            status = Status.BLOCKED if previous["status"] == "blocked" else Status.FAIL
            report.finding(check, f"Gate report reports/{path.name} is {previous['status']}", status)
        else:
            report.finding(check, "Gate passed on the current inputs.")
    if report.status != Status.PASS:
        return
    bundle = _bundle(paths["bundle"])
    md = _text(paths["manuscript"])
    items = inventory(md)
    ledger, obligations = _claims(paths["claims"], md, bundle)
    verified_checks = {name: CheckResult(name) for name in readiness.ASSET_CHECKS}
    assessment = readiness.compute(validate.manuscript_text_problems(md, items, bundle), bundle, items,
                                   verified_checks, obligations, ledger, review.centrality(items, {}, ledger),
                                   None, LocalPaths(project))
    for name in ("manuscript_complete", "citation_identity", "review_coverage", "review_findings", "asset_checks"):
        result = assessment[name]
        message = result["reason"]
        if result["items"]:
            message += ": " + ", ".join(result["items"])
        report.finding(f"readiness.{name}", message, Status.PASS if result["pass"] else Status.FAIL)
