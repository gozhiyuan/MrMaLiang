"""Offline console entry point for the manifest's implemented operations."""

from __future__ import annotations

import argparse
import importlib
import json
import os
import shutil
import sys
import tempfile
from collections.abc import Iterator
from contextlib import contextmanager
from importlib.metadata import version
from pathlib import Path

from . import gates, producers, tools
from .contract import manifest_path
from .digests import directory_files
from .gate_report import InvalidInput, Report, Status, input_files, write_temp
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
    "prepare-sources": producers.prepare_sources,
    "render": producers.render_manuscript,
}
# Producers that write files build into a staging tree and take the probed PDF engine.
PRODUCERS = {"prepare-sources", "render"}
PDF_VERBS = {"render"}

# Startup diagnostics must work even if the manifest cannot be read.
STARTUP_TOOLS = {
    "validate-bundle": ("pypdf",),
    "validate-manuscript": ("pandoc",),
    "validate-claims": ("pypdf",),
    "validate-assets": ("matplotlib",),
    "validate-readiness": ("pypdf", "pandoc"),
    "doctor": ("matplotlib", "pandoc", "pypdf"),
    "prepare-sources": ("pypdf",),
    "render": ("pandoc", "matplotlib"),
}
NOT_GATES = {"doctor", *PRODUCERS}


class Parser(argparse.ArgumentParser):
    def error(self, message: str) -> None:
        raise InvalidInput(message)


class UniquePath(argparse.Action):
    def __call__(self, parser, namespace, values, option_string=None):
        if getattr(namespace, self.dest) is not None:
            parser.error(f"{option_string} may only be specified once")
        setattr(namespace, self.dest, values)


def _parser(entries: dict[str, dict]) -> Parser:
    parser = Parser(prog="mrmaliang", allow_abbrev=False, description=__doc__)
    verbs = parser.add_subparsers(dest="verb", required=True)
    for verb, entry in entries.items():
        description = entry["description"] if entry["implemented"] else "Declared for a future release."
        command = verbs.add_parser(verb, help=description, allow_abbrev=False)
        template = entry["command"][2:]
        for flag, placeholder in zip(template[::2], template[1::2], strict=True):
            command.add_argument(flag, dest=placeholder[1:-1], type=Path, action=UniquePath, required=True)
    return parser


def _recover_report_target(args: list[str], verb: str | None, *, output_flag: str | None = None) -> Path | None:
    """Recover a single destination while protecting possible input paths."""
    seen = set()
    supplied = {}
    target = None
    index = 0
    while index < len(args):
        arg = args[index]
        index += 1
        if arg == "--" or (arg.startswith("-") and not arg.startswith("--")):
            return None
        if not arg.startswith("--"):
            supplied[str(index)] = Path(arg)
            continue
        flag, separator, value = arg.partition("=")
        if flag in seen:
            return None
        seen.add(flag)
        has_value = bool(separator)
        if not separator and index < len(args) and not args[index].startswith("-"):
            value = args[index]
            index += 1
            has_value = True
        if has_value and not value:
            return None
        if flag == "--report":
            target = Path(value) if value else None
        elif value:
            name = "project" if verb == "validate-readiness" and flag == "--project" else flag
            supplied[name] = Path(value)
    if target is None:
        return None
    try:
        entries = [{"name": name, "kind": "file" if name == output_flag else "directory"} for name in supplied]
        return _report_target(target, entries, supplied)
    except (InvalidInput, OSError, RuntimeError, ValueError):
        return None


def _state() -> LocalPaths | None:
    state = os.environ.get("MRMALIANG_HOME")
    return LocalPaths(Path(state)) if state is not None else None


def _pandoc() -> tools.Pandoc:
    state = _state()
    if state is not None:
        return tools.probe_pandoc(state)
    return tools.probe(tools.find_pandoc())


def _probe_pdf_engine(report: Report, environ: dict) -> tools.PdfEngine:
    """An absent engine is recorded as probed and found nothing; a probe error blocks the run."""
    engine = tools.probe_pdf_engine(_state(), offline=True, environ=environ)
    if engine.ok:
        report.tools[engine.name] = engine.version
        report.finding("env.pdf_engine", f"{engine.name} {engine.version} is available.")
    elif engine.blocked:
        if engine.name:
            report.tools[engine.name] = None
        report.finding("env.pdf_engine", engine.blocked, Status.BLOCKED)
    else:
        report.tools.update(dict.fromkeys(tools.PDF_ENGINES))
    return engine


def _out_dir(out: Path, inputs: dict[str, Path], target: Path) -> Path:
    """The output directory, refused when it overlaps an input or the report, or already holds files."""
    out = out.resolve()
    if out == target or out == target.resolve():
        raise InvalidInput(f"Output directory {out} is the report path")
    for name, root in inputs.items():
        if out == root or out.is_relative_to(root) or root.is_relative_to(out):
            raise InvalidInput(f"Output directory {out} overlaps the {name} input")
    if out.exists() or out.is_symlink():
        if not out.is_dir():
            raise InvalidInput(f"Output directory {out} is not a directory")
        try:
            existing = directory_files(out, exclude=target)
        except (OSError, ValueError) as exc:
            raise InvalidInput(f"Cannot read output directory {out}: {exc}") from exc
        if existing:
            raise InvalidInput(f"Output directory {out} already holds files; give an empty or new directory")
    return out


# Writable caches and temporary files a producer run (and the tools it launches) may touch.
SANDBOX_DIRS = {"MPLCONFIGDIR": "matplotlib", "XDG_CACHE_HOME": "cache", "TMPDIR": "tmp", "TEMP": "tmp",
                "TMP": "tmp"}


@contextmanager
def _sandbox(work: Path):
    """Point writable caches and temp files at `work` (inside the staging root) for this process and every
    tool it launches, then restore the environment."""
    saved = {name: os.environ.get(name) for name in SANDBOX_DIRS}
    saved_tempdir = tempfile.tempdir
    try:
        for name, sub in SANDBOX_DIRS.items():
            (work / sub).mkdir(parents=True, exist_ok=True)
            os.environ[name] = str(work / sub)
        tempfile.tempdir = None
        yield
    finally:
        for name, value in saved.items():
            if value is None:
                os.environ.pop(name, None)
            else:
                os.environ[name] = value
        tempfile.tempdir = saved_tempdir


def _collision(tree: Path, rel: Path) -> str | None:
    """A staged artifact that a report at `rel` (relative to the output directory) would replace or nest in."""
    for depth in range(1, len(rel.parts) + 1):
        staged = tree.joinpath(*rel.parts[:depth])
        if staged.is_file() or staged.is_symlink():
            return Path(*rel.parts[:depth]).as_posix()
    if (tree / rel).is_dir():
        return rel.as_posix()
    return None


def _commit(report: Report, root: Path, tree: Path, out: Path, target: Path) -> None:
    """Publish the staged `tree` as `out` together with the report, or leave everything as it was.

    The report is serialized from the staged files and preflighted first: inside `out` it joins the tree,
    elsewhere it is written next to its destination. The tree is then committed by one rename (an existing,
    file-free `out` is set aside in the staging `root` first), and the report is renamed into place. A
    failure at any step undoes the earlier ones, so a previous report and the old `out` survive."""
    files = directory_files(tree)
    inside = target.is_relative_to(out)
    if inside and (conflict := _collision(tree, target.relative_to(out))):
        raise InvalidInput(f"Report path {target} collides with the produced artifact {conflict}")
    text = report.serialize(files)
    pending = None
    if inside:
        staged = tree / target.relative_to(out)
        staged.parent.mkdir(parents=True, exist_ok=True)
        staged.write_text(text, encoding="utf-8")
    else:
        pending = write_temp(target.parent, text)
    previous = root / "previous"
    try:
        if out.exists():
            os.rename(out, previous)
        try:
            os.rename(tree, out)
        except OSError:
            if previous.exists():
                os.rename(previous, out)
            raise
        if pending is not None:
            try:
                os.replace(pending, target)
            except OSError:
                os.rename(out, tree)
                if previous.exists():
                    os.rename(previous, out)
                raise
    finally:
        if pending is not None:
            pending.unlink(missing_ok=True)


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
    destinations = {target, target.resolve()}
    for entry in entries:
        name = entry["name"]
        if name not in inputs:
            continue
        root = inputs[name].resolve()
        for destination in destinations:
            if name == "project" and destination.is_relative_to(root):
                rel = destination.relative_to(root)
                if rel.parts and rel.parts[0] not in {"bundle", "assets", "manuscript.md", "claims.jsonl",
                                                    "attestations.jsonl", "resolutions.json"} and not (
                        rel.parent == Path("reports") and rel.stem in gates.READINESS_PREREQUISITES):
                    continue
            if destination == root or (entry["kind"] == "directory" and destination.is_relative_to(root)):
                raise InvalidInput(f"Report path {target} overlaps a supplied input")
    return target


def _digest_inputs(report: Report, paths: dict[str, Path], target: Path) -> Iterator[tuple[str, str, dict[str, str]]]:
    for item in report.entry["inputs"]:
        name, kind = item["name"], item["kind"]
        path = paths[name]
        yield name, kind, input_files(path, kind, exclude=target)


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    verb = args[0] if args else None
    try:
        manifest = json.loads(manifest_path().read_text(encoding="utf-8"))
        schema_version = manifest["schema_version"]
        entries = {entry["command"][1]: entry for entry in manifest["validators"]}
        parser = _parser(entries)
        entry = entries.get(verb)
        if entry is not None:
            report = Report(entry, schema_version)
            required = sorted({tool for item in entries.values() if item["implemented"]
                               for tool in item["required_tools"]}) if verb == "doctor" else entry["required_tools"]
            report.tools = dict.fromkeys(required)
    except Exception as exc:
        message = f"CLI startup failed ({type(exc).__name__}): {exc}"
        if verb not in STARTUP_TOOLS:
            print(f"mrmaliang: {message}", file=sys.stderr)
            return int(Status.ERROR)
        report = Report({"name": f"mrmaliang.{verb}", "gate": verb not in NOT_GATES}, "1.1",
                        tools=dict.fromkeys(STARTUP_TOOLS[verb]))
        report.finding("run.startup", message, Status.ERROR)
        return _finish(report, _recover_report_target(args[1:], verb))
    if entry is None:
        try:
            parser.parse_args(args)
        except InvalidInput as exc:
            print(f"mrmaliang: {exc}", file=sys.stderr)
            return int(Status.INVALID)

    target = staging = None
    committed = False
    command = entry["command"]
    output_flag = command[command.index("{out_dir}") - 1] if "{out_dir}" in command else None
    try:
        if not entry["implemented"]:
            target = _recover_report_target(args[1:], verb, output_flag=output_flag)
            message = f"{verb} is declared in validators.json but not implemented in {version('mrmaliang')}"
            report.finding("input.unimplemented", message, Status.INVALID)
            if target is not None:
                print(f"mrmaliang: {message}", file=sys.stderr)
            return _finish(report, target)
        try:
            parsed = parser.parse_args(args)
        except InvalidInput:
            target = _recover_report_target(args[1:], verb, output_flag=output_flag)
            raise
        paths = {item["name"]: getattr(parsed, item["name"]).resolve() for item in entry["inputs"]}
        target = _report_target(parsed.report, entry["inputs"], paths)
        out = _out_dir(parsed.out_dir, paths, target) if verb in PRODUCERS else None
        for name, kind, files in _digest_inputs(report, paths, target):
            report.add_input(name, kind, files)
        if out is None:
            _run(report, paths, target, VERBS[parsed.verb])
        else:
            # The staging root is a hidden sibling of out_dir, removed before exit. It holds the artifact
            # tree, which becomes out_dir in one rename, and the caches and temp files of this run.
            environ = dict(os.environ)
            out.parent.mkdir(parents=True, exist_ok=True)
            staging = Path(tempfile.mkdtemp(prefix=f".{out.name}.mrmaliang-", dir=out.parent))
            tree = staging / "tree"
            tree.mkdir()
            with _sandbox(staging / "work"):
                producer = VERBS[parsed.verb]
                _run(report, paths, target, lambda r, p, pandoc: producer(
                    r, p, pandoc, tree, _probe_pdf_engine(r, environ) if verb in PDF_VERBS else None))
                if report.status == Status.PASS:
                    # Outputs are published only on a pass: any other status means nothing was produced.
                    _commit(report, staging, tree, out, target)
                    committed = True
    except InvalidInput as exc:
        report.finding("input.invalid", str(exc), Status.INVALID)
    except Exception as exc:
        report.finding("run.error", f"{type(exc).__name__}: {exc}", Status.ERROR)
    finally:
        if staging is not None:
            shutil.rmtree(staging, ignore_errors=True)

    return int(report.status) if committed else _finish(report, target)


def _run(report: Report, paths: dict[str, Path], target: Path, operation) -> None:
    """Probe the required tools, run the operation, and refuse a pass if an input changed meanwhile."""
    pandoc = _probe_required(report)
    if report.status != Status.PASS:
        return
    operation(report, paths, pandoc)
    if report.status == Status.PASS:
        for name, _, files in _digest_inputs(report, paths, target):
            before = {row["path"]: row["sha256"] for row in report.inputs if row["name"] == name}
            if files != before:
                raise InvalidInput(f"The {name} input changed during validation")


def _finish(report: Report, target: Path | None) -> int:
    if target is None:
        print(f"mrmaliang: {report.findings[-1]['message']}", file=sys.stderr)
    else:
        try:
            report.write(target)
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
