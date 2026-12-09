"""Offline console entry point for the manifest's implemented operations."""

from __future__ import annotations

import argparse
import importlib
import json
import os
import sys
from collections.abc import Iterator
from pathlib import Path

from . import gates, tools
from .contract import manifest_path
from .gate_report import InvalidInput, Report, Status, input_files
from .paths import LocalPaths


def doctor(report: Report, inputs: dict[str, Path], pandoc: tools.Pandoc | None) -> None:
    report.finding("doctor.environment", "Required tools for all implemented gates are available.")


VERBS = {
    "validate-bundle": gates.validate_bundle,
    "validate-manuscript": gates.validate_manuscript,
    "validate-claims": gates.validate_claims,
    "validate-assets": gates.validate_assets,
    "validate-readiness": gates.validate_readiness,
    "doctor": doctor,
}


class Parser(argparse.ArgumentParser):
    def error(self, message: str) -> None:
        raise InvalidInput(message)


def _parser(entries: dict[str, dict]) -> Parser:
    parser = Parser(prog="mrmaliang", allow_abbrev=False, description=__doc__)
    verbs = parser.add_subparsers(dest="verb", required=True)
    for verb, entry in entries.items():
        command = verbs.add_parser(verb, help=entry["description"], allow_abbrev=False)
        template = entry["command"][2:]
        for flag, placeholder in zip(template[::2], template[1::2], strict=True):
            command.add_argument(flag, dest=placeholder[1:-1], type=Path, required=True)
    return parser


def _path_arg(argv: list[str], flag: str) -> Path | None:
    for index, arg in enumerate(argv):
        if arg == "--":
            break
        if arg.startswith(flag + "="):
            return Path(arg.split("=", 1)[1])
        if arg == flag and index + 1 < len(argv) and not argv[index + 1].startswith("-"):
            return Path(argv[index + 1])
    return None


def _pandoc() -> tools.Pandoc:
    state = os.environ.get("MRMALIANG_HOME")
    if state is not None:
        return tools.probe_pandoc(LocalPaths(Path(state)))
    return tools.probe(tools.find_pandoc())


def _probe_required(report: Report) -> tools.Pandoc | None:
    pandoc = None
    for name in report.tools:
        blocked = None
        if name == "pandoc":
            pandoc = _pandoc()
            if pandoc.ok:
                report.tools[name] = ".".join(map(str, pandoc.version))
            else:
                blocked = pandoc.blocked
                if blocked == tools.NO_PANDOC:
                    blocked = f"Pandoc executable was not found on PATH ({os.pathsep.join(os.get_exec_path())})."
        else:
            try:
                module = importlib.import_module(name)
                report.tools[name] = module.__version__
            except (ImportError, OSError) as exc:
                blocked = f"Cannot import required tool {name}: {exc}"
        report.finding(f"env.{name}", blocked or f"{name} {report.tools[name]} is available.",
                       Status.BLOCKED if blocked else Status.PASS)
    return pandoc


def _report_target(target: Path, entries: list[dict], inputs: dict[str, Path]) -> Path:
    target = target.parent.resolve() / target.name
    destination = target.resolve()
    for entry in entries:
        name = entry["name"]
        if name not in inputs:
            continue
        root = inputs[name].resolve()
        if name == "project" and destination.is_relative_to(root):
            rel = destination.relative_to(root)
            if rel.parts and rel.parts[0] not in {"bundle", "assets", "manuscript.md", "claims.jsonl",
                                                "attestations.jsonl", "resolutions.json"} and not (
                    rel.parent == Path("reports") and rel.stem in VERBS.keys() - {"validate-readiness", "doctor"}):
                continue
        if destination == root or (entry["kind"] == "directory" and destination.is_relative_to(root)):
            raise InvalidInput(f"Report path {target} overlaps the {name} input")
    return target


def _digest_inputs(report: Report, paths: dict[str, Path], target: Path) -> Iterator[tuple[str, str, dict[str, str]]]:
    for item in report.entry["inputs"]:
        name, kind = item["name"], item["kind"]
        path = paths[name]
        yield name, kind, input_files(path, kind, exclude=target)


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    manifest = json.loads(manifest_path().read_text(encoding="utf-8"))
    entries = {entry["command"][1]: entry for entry in manifest["validators"] if entry["implemented"]}
    parser = _parser(entries)
    entry = entries.get(args[0]) if args else None
    if entry is None:
        try:
            parser.parse_args(args)
        except InvalidInput as exc:
            print(f"mrmaliang: {exc}", file=sys.stderr)
            return int(Status.INVALID)

    report = Report(entry, manifest["schema_version"])
    required = entry["required_tools"] if entry["gate"] else sorted({
        tool for item in entries.values() for tool in item["required_tools"]})
    report.tools = dict.fromkeys(required)
    target = out_dir = None
    try:
        try:
            parsed = parser.parse_args(args)
        except InvalidInput:
            # Recover a report location from an otherwise bad invocation, without replacing a supplied input.
            candidate = _path_arg(args[1:], "--report")
            if candidate is not None:
                paths = {item["name"]: path for item in entry["inputs"]
                         if (path := _path_arg(args[1:], f"--{item['name']}")) is not None}
                target = _report_target(candidate, entry["inputs"], paths)
            raise
        paths = {item["name"]: getattr(parsed, item["name"]).resolve() for item in entry["inputs"]}
        target = _report_target(parsed.report, entry["inputs"], paths)
        out_dir = getattr(parsed, "out_dir", None)
        for name, kind, files in _digest_inputs(report, paths, target):
            report.add_input(name, kind, files)
        pandoc = _probe_required(report)
        if report.status == Status.PASS:
            VERBS[parsed.verb](report, paths, pandoc)
            if report.status == Status.PASS:
                for name, _, files in _digest_inputs(report, paths, target):
                    before = {row["path"]: row["sha256"] for row in report.inputs if row["name"] == name}
                    if files != before:
                        raise InvalidInput(f"The {name} input changed during validation")
    except InvalidInput as exc:
        report.finding("input.invalid", str(exc), Status.INVALID)
    except Exception as exc:
        report.finding("run.error", f"{type(exc).__name__}: {exc}", Status.ERROR)

    if target is None:
        print(f"mrmaliang: {report.findings[-1]['message']}", file=sys.stderr)
    else:
        try:
            report.write(target, out_dir=out_dir)
        except Exception as exc:
            message = f"cannot write report {target}: {exc}"
            report.finding("run.report", message, Status.ERROR)
            try:
                report.write(target)
            except Exception:
                print(f"mrmaliang: {message}", file=sys.stderr)
    return int(report.status)


if __name__ == "__main__":
    sys.exit(main())
