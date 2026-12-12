"""Offline console entry point for the manifest's implemented operations."""

from __future__ import annotations

import argparse
import errno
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
# The exact report files validate-readiness reads from <project>/reports/.
READINESS_REPORTS = {f"{verb}.json" for verb in gates.READINESS_PREREQUISITES}
# Project entries a readiness report must not land on (besides reports/<READINESS_REPORTS>).
PROJECT_RESERVED = {"bundle", "assets", "manuscript.md", "claims.jsonl", "attestations.jsonl", "resolutions.json"}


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


def _recover_report_target(args: list[str], verb: str | None) -> Path | None:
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
        # Every supplied path, the output directory included, protects everything beneath it.
        entries = [{"name": name, "kind": "directory"} for name in supplied]
        return _report_target(target, entries, supplied), entries, supplied
    except (InvalidInput, OSError, RuntimeError, ValueError):
        return None


def _recover_report_dir(args: list[str], verb: str | None) -> ReportDir | None:
    """For error reports (startup failure, malformed arguments, unimplemented verb): the same identity
    containment as a normal run, against every supplied path and the planned out_dir (made to exist for the
    check, as in a normal run). If the check fails or cannot run, None: nothing is written."""
    recovered = _recover_report_target(args, verb)
    if recovered is None:
        return None
    target, entries, supplied = recovered
    out = claimed = None
    try:
        out = supplied["--out"].resolve() if "--out" in supplied else None
        claimed = _claim_out_dir(out) if out is not None else []
        return _open_report_dir(target, entries, supplied, out)
    except Exception:
        _remove_dirs(claimed or [])
        claimed = None
        return None
    finally:
        _remove_dirs([path for path in claimed or [] if path == out])


def _state() -> LocalPaths | None:
    state = os.environ.get("MRMALIANG_HOME")
    return LocalPaths(Path(state).absolute()) if state is not None else None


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


STAGING_PREFIX = "mrmaliang-staging-"  # staging dirs are named .<out_dir name>.mrmaliang-staging-<random>


class ReportRefused(InvalidInput):
    """The report path is an input or output, or inside one. Nothing at all is written for this."""


class ReportInsideOutput(ReportRefused):
    """The report path lies inside the output directory."""


def _identity(path: Path) -> tuple[int, int] | None:
    """The file `path` names (device, inode), following symlinks; None if it does not exist."""
    try:
        st = os.stat(path)
    except OSError:
        return None
    return st.st_dev, st.st_ino


def _existing_chain(target: Path) -> list[tuple[Path, tuple[int, int]]]:
    """`target` (if it exists) and each existing ancestor, nearest first, with its filesystem identity."""
    chain = []
    for path in (target, *target.parents):
        ident = _identity(path)
        if ident is not None:
            chain.append((path, ident))
    return chain


def _file_identities(root: Path) -> set[tuple[int, int]]:
    if root.is_file():
        return {_identity(root)}
    found = set()
    for base, _, names in os.walk(root):
        found.update(_identity(Path(base) / name) for name in names)
    found.discard(None)
    return found


def _check_report_inputs(target: Path, entries: list[dict], inputs: dict[str, Path]) -> None:
    """Refuse a report path that is, by filesystem identity rather than spelling, a supplied input or inside a
    directory input (case-insensitive and other aliases). Reserved project names compare case-insensitively."""
    chain = _existing_chain(target)
    target_ident = _identity(target)
    hardlinked = target_ident is not None and os.stat(target).st_nlink > 1
    for entry in entries:
        name = entry["name"]
        if name not in inputs:
            continue
        root = inputs[name]
        root_ident = _identity(root)
        for path, ident in chain:
            if ident != root_ident:
                continue
            if path == target or entry["kind"] != "directory":
                raise ReportRefused(f"Report path {target} overlaps a supplied input")
            rel = target.relative_to(path)
            if name == "project" and not _reserved_in_project(rel):
                continue
            raise ReportRefused(f"Report path {target} overlaps a supplied input")
        if hardlinked and target_ident in _file_identities(root):
            raise ReportRefused(f"Report path {target} is the same file as part of the {name} input")


def _reserved_in_project(rel: Path) -> bool:
    folded = [part.casefold() for part in rel.parts]
    if folded and folded[0] in PROJECT_RESERVED:
        return True
    return len(folded) == 2 and folded[0] == "reports" and folded[1] in {n.casefold() for n in READINESS_REPORTS}


def _check_report_output(target: Path, out: Path) -> None:
    """Refuse a report path inside `out` (or the same file as one of its files), by filesystem identity."""
    out_ident = _identity(out)
    if out_ident is None:
        return
    if any(ident == out_ident for _, ident in _existing_chain(target)):
        raise ReportInsideOutput(f"Report path {target} is inside the output directory {out}; "
                                 "give a report path outside it")
    target_ident = _identity(target)
    if target_ident is not None and target_ident in _file_identities(out):
        raise ReportInsideOutput(f"Report path {target} is the same file as one in the output directory {out}; "
                                 "give a report path outside it")


def _make_dirs(path: Path) -> list[Path]:
    """mkdir -p `path`; return the directories this call created, outermost first."""
    missing = []
    for candidate in (path, *path.parents):
        if candidate.exists():
            break
        missing.append(candidate)
    created = []
    for directory in reversed(missing):
        try:
            os.mkdir(directory, 0o700 if directory == path else 0o777)
        except FileExistsError:
            continue
        created.append(directory)
    return created


def _remove_dirs(created: list[Path]) -> None:
    for directory in reversed(created):
        try:
            os.rmdir(directory)
        except OSError:
            pass


def _out_dir(out: Path, inputs: dict[str, Path], target: Path) -> Path:
    """The output directory: absent or an empty directory, outside every input, with the report outside it.
    Refusals touch nothing on disk."""
    out = out.resolve()
    if target == out or target.is_relative_to(out) or target.resolve().is_relative_to(out):
        raise ReportInsideOutput(f"Report path {target} is inside the output directory {out}; "
                                 "give a report path outside it")
    _check_report_output(target, out)
    for name, root in inputs.items():
        if out == root or out.is_relative_to(root) or root.is_relative_to(out):
            raise InvalidInput(f"Output directory {out} overlaps the {name} input")
        out_chain = {ident for _, ident in _existing_chain(out)}
        if _identity(root) in out_chain or _identity(out) in {ident for _, ident in _existing_chain(root)}:
            raise InvalidInput(f"Output directory {out} overlaps the {name} input")
    if out.exists() or out.is_symlink():
        if not out.is_dir():
            raise InvalidInput(f"Output directory {out} is not a directory")
        try:
            empty = not any(out.iterdir())
        except OSError as exc:
            raise InvalidInput(f"Cannot read output directory {out}: {exc}") from exc
        if not empty:
            raise InvalidInput(f"Output directory {out} is not empty; give an absent or empty directory")
    return out


def _claim_out_dir(out: Path) -> list[Path]:
    """Create an absent `out` (and its missing parents) for the duration of the report checks: an alias of a
    directory that does not exist yet has no identity to compare. Returns what was created, for
    `_remove_dirs` right after the checks (the parents are kept, as a run creates them anyway, unless the
    report path is refused)."""
    return _make_dirs(out)


class ReportDir:
    """The report's parent directory, opened once after validation. The report is written and renamed
    through this descriptor, so replacing the parent path (say, with a symlink) later cannot redirect it."""

    def __init__(self, target: Path):
        """A parent that cannot be created or opened as a directory (say, mode 0300) makes the report path
        unusable: refused, so nothing is written. There is no path-based fallback."""
        self.target, self.fd, created = target, None, []
        try:
            created = _make_dirs(target.parent)
            self.fd = os.open(target.parent, os.O_RDONLY | os.O_DIRECTORY)
        except OSError as exc:
            _remove_dirs(created)
            raise ReportRefused(f"Cannot open the report directory {target.parent} ({exc.strerror or exc}); "
                                "no report was written") from exc
        self.created = created
        st = os.fstat(self.fd)
        self.identity = st.st_dev, st.st_ino

    def close(self) -> None:
        if self.fd is not None:
            os.close(self.fd)
            self.fd = None


def _publish(staging: Path, out: Path) -> None:
    """Publish the staged tree as `out` with one rename(2). POSIX replaces only an absent or empty directory, so
    a run that lost a race to another publisher fails here (error) and never clobbers the other's output."""
    try:
        os.rename(staging, out)
    except OSError as exc:
        if exc.errno in (errno.EXDEV, errno.EBUSY):
            raise InvalidInput(f"Cannot publish into {out}: it is a mount point or on another filesystem than "
                               f"its parent ({os.strerror(exc.errno)}). Output at a mount root is not supported; "
                               "give a directory inside the mounted filesystem.") from exc
        raise OSError(exc.errno, f"Cannot publish into {out}: {exc.strerror}. Another run may have published "
                                 "there first; its output was left untouched.") from exc


# Writable caches and temporary files a producer run (and the tools it launches) may touch.
SANDBOX_DIRS = {"MPLCONFIGDIR": "matplotlib", "XDG_CACHE_HOME": "cache", "TMPDIR": "tmp", "TEMP": "tmp",
                "TMP": "tmp"}
# network: false. Every proxy-aware client the run launches (Tectonic's bundle fetch, Pandoc's resource
# fetch) is sent to a loopback port where nothing listens, and no host is exempt from the proxy.
PROXY_VARS = ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "FTP_PROXY",
              "http_proxy", "https_proxy", "all_proxy", "ftp_proxy")
NO_PROXY_VARS = ("NO_PROXY", "no_proxy")


@contextmanager
def _sandbox(work: Path):
    """For this process and every tool it launches: point writable caches and temp files at `work` (inside
    the staging dir) and block network egress through a dead loopback proxy; then restore the environment."""
    names = (*SANDBOX_DIRS, *PROXY_VARS, *NO_PROXY_VARS)
    saved = {name: os.environ.get(name) for name in names}
    saved_tempdir = tempfile.tempdir
    try:
        for name, sub in SANDBOX_DIRS.items():
            (work / sub).mkdir(parents=True, exist_ok=True)
            os.environ[name] = str(work / sub)
        for name in PROXY_VARS:
            os.environ[name] = tools.OFFLINE_PROXY
        for name in NO_PROXY_VARS:
            os.environ.pop(name, None)
        tempfile.tempdir = None
        yield
    finally:
        for name, value in saved.items():
            if value is None:
                os.environ.pop(name, None)
            else:
                os.environ[name] = value
        tempfile.tempdir = saved_tempdir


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
                if rel.parts and rel.parts[0] not in PROJECT_RESERVED and not (
                        rel.parent == Path("reports") and rel.name in READINESS_REPORTS):
                    continue
            if destination == root or (entry["kind"] == "directory" and destination.is_relative_to(root)):
                raise ReportRefused(f"Report path {target} overlaps a supplied input")
    _check_report_inputs(target, entries, inputs)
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
        return _finish(report, _recover_report_dir(args[1:], verb))
    if entry is None:
        try:
            parser.parse_args(args)
        except InvalidInput as exc:
            print(f"mrmaliang: {exc}", file=sys.stderr)
            return int(Status.INVALID)

    target = staging = published = report_dir = None
    try:
        if not entry["implemented"]:
            report_dir = _recover_report_dir(args[1:], verb)
            message = f"{verb} is declared in validators.json but not implemented in {version('mrmaliang')}"
            report.finding("input.unimplemented", message, Status.INVALID)
            if report_dir is not None:
                print(f"mrmaliang: {message}", file=sys.stderr)
            return _finish(report, report_dir)
        try:
            parsed = parser.parse_args(args)
        except InvalidInput:
            report_dir = _recover_report_dir(args[1:], verb)
            raise
        paths = {item["name"]: getattr(parsed, item["name"]).resolve() for item in entry["inputs"]}
        target = _report_target(parsed.report, entry["inputs"], paths)
        claimed, out, out_error = [], None, None
        try:
            # The report directory is opened before any report can be written, rejections included.
            if verb in PRODUCERS:
                try:
                    out = _out_dir(parsed.out_dir, paths, target)
                except ReportRefused:
                    raise
                except InvalidInput as exc:  # an invalid out_dir: reported, but out_dir is never touched
                    out_error = exc
                if out is not None:
                    claimed = _claim_out_dir(out)
            planned = out if out is not None or verb not in PRODUCERS else parsed.out_dir.resolve()
            report_dir = _open_report_dir(target, entry["inputs"], paths, planned)
        except ReportRefused:
            _remove_dirs(claimed)
            raise
        finally:
            _remove_dirs([path for path in claimed if path == out])  # the placeholder: publishing creates out
        if out_error is not None:
            raise out_error
        for name, kind, files in _digest_inputs(report, paths, target):
            report.add_input(name, kind, files)
        if out is None:
            _run(report, paths, target, VERBS[parsed.verb])
        else:
            # A private (0700) staging dir next to out_dir, on the same filesystem. It becomes out_dir in one
            # rename. Its .mrmaliang-work holds this run's caches and temp files and is removed before that.
            environ = dict(os.environ)
            staging = Path(tempfile.mkdtemp(prefix=f".{out.name}.{STAGING_PREFIX}", dir=out.parent))
            work = staging / ".mrmaliang-work"
            producer = VERBS[parsed.verb]
            with _sandbox(work):
                _run(report, paths, target, lambda r, p, pandoc: producer(
                    r, p, pandoc, staging, _probe_pdf_engine(r, environ) if verb in PDF_VERBS else None))
            shutil.rmtree(work)
            if report.status == Status.PASS:
                # Outputs are published only on a pass: any other status means nothing was produced.
                files = directory_files(staging)
                _publish(staging, out)
                staging, published = None, files
    except InvalidInput as exc:
        report.finding("input.invalid", str(exc), Status.INVALID)
    except Exception as exc:
        report.finding("run.error", f"{type(exc).__name__}: {exc}", Status.ERROR)
    finally:
        if staging is not None:
            shutil.rmtree(staging, ignore_errors=True)

    # The report is written only now that the publish result is known.
    return _finish(report, report_dir, published)


def _open_report_dir(target: Path, entries: list[dict], inputs: dict[str, Path], out: Path | None) -> ReportDir:
    """Open the report's parent once, then re-check the report path by identity now that every directory
    involved exists (including a just-created placeholder out_dir)."""
    _check_report_inputs(target, entries, inputs)
    if out is not None:
        _check_report_output(target, out)
    report_dir = ReportDir(target)
    try:
        if report_dir.identity != _identity(target.parent):
            raise ReportRefused(f"Report directory {target.parent} changed while it was being opened")
        _check_report_inputs(target, entries, inputs)
        if out is not None:
            _check_report_output(target, out)
    except BaseException:
        report_dir.close()
        _remove_dirs(report_dir.created)
        raise
    return report_dir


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


def _finish(report: Report, report_dir: ReportDir | None, out_files: dict[str, str] | None = None) -> int:
    """Write the report through its opened directory, or, with none (a refused or unusable report path), write
    nothing and print the reason on stderr. Every report write goes through that descriptor."""
    if report_dir is None:
        print(f"mrmaliang: {report.findings[-1]['message']}", file=sys.stderr)
        return int(report.status)
    target = report_dir.target
    try:
        try:
            report.write(target, out_files=out_files, dir_fd=report_dir.fd)
        except Exception as exc:
            message = f"cannot write report {target}: {exc}"
            report.finding("run.report", message, Status.ERROR)
            try:
                report.write(target, dir_fd=report_dir.fd)
            except Exception:
                print(f"mrmaliang: {message}", file=sys.stderr)
    finally:
        report_dir.close()
    return int(report.status)


if __name__ == "__main__":
    sys.exit(main())
