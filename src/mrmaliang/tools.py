"""Freeze external tool identities (`maliang doctor`). Builds use only the frozen binaries."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
from dataclasses import dataclass, field
from pathlib import Path

from . import bounded
from .paths import StatePaths

MIN_PANDOC = (2, 11)
PROBE_TIMEOUT = 10
NO_PANDOC = "No verified executable Pandoc. Run `maliang doctor`."
TEX_ENV = {"openin_any": "p", "openout_any": "p", "shell_escape": "f"}


class ToolError(Exception):
    pass


def sha_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _version(path: str) -> str:
    try:
        out = subprocess.run([path, "--version"], capture_output=True, text=True, timeout=30).stdout
    except (OSError, subprocess.TimeoutExpired):
        return ""
    m = re.search(r"(\d+(?:\.\d+)+)", out)
    return m.group(1) if m else ""


def _record(path: str | None) -> dict | None:
    if not path:
        return None
    # Keep the invoked name: e.g. xelatex is a symlink to xetex and pandoc validates the engine name.
    path = os.path.abspath(path)
    return {"path": path, "sha256": sha_file(os.path.realpath(path)), "version": _version(path)}


def doctor(home: StatePaths, pandoc_path: str | None = None) -> dict:
    pandoc = _record(pandoc_path or shutil.which("pandoc"))
    if pandoc is None:
        raise ToolError("pandoc not found; install pandoc >= 2.11 or pass --pandoc PATH")
    ver = tuple(int(x) for x in pandoc["version"].split(".")[:2]) if pandoc["version"] else (0, 0)
    if ver < MIN_PANDOC:
        raise ToolError(f"pandoc {pandoc['version']} at {pandoc['path']} is older than 2.11")
    engine = None
    for name in ("xelatex", "tectonic"):
        rec = _record(shutil.which(name))
        if rec:
            engine = {"name": name, **rec}
            break
    data = {"pandoc": pandoc, "pdf_engine": engine}
    tmp = home.tools_path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=1))
    os.replace(tmp, home.tools_path)
    return data


@dataclass(frozen=True)
class _ToolRecord:
    data: dict = field(default_factory=dict)
    sha256: str = "-"
    blocked: str | None = None


def _load_record(home: StatePaths) -> _ToolRecord:
    path = home.tools_path
    digest = "-"
    try:
        contents = path.read_bytes()
        digest = hashlib.sha256(contents).hexdigest()
        data = json.loads(contents)
        if not isinstance(data, dict):
            raise ValueError("expected a JSON object")
    except (OSError, ValueError, RecursionError) as exc:
        return _ToolRecord(sha256=digest, blocked=f"Cannot read tool record {path}: {exc}. Run `maliang doctor`.")
    return _ToolRecord(data=data, sha256=digest)


def load(home: StatePaths) -> dict:
    return _load_record(home).data


def _verified(rec: dict | None) -> str | None:
    path = rec.get("path") if rec else None
    if not path or not os.path.isfile(path) or not os.access(path, os.X_OK):
        return None
    try:
        return path if sha_file(path) == rec["sha256"] else None
    except OSError:
        return None


@dataclass
class Pandoc:
    """A Pandoc probed at use time. `path` is usable only while `blocked` is None; once any launch fails,
    `blocked` holds a diagnostic naming the path and every later run returns None."""
    path: str | None = None
    blocked: str | None = NO_PANDOC
    version: tuple[int, ...] = ()
    record_sha: str = "-"

    @property
    def ok(self) -> bool:
        return self.blocked is None and self.path is not None

    @property
    def mathml_arg(self) -> str:
        return "--math-method=mathml" if self.version >= (3, 11) else "--mathml"

    def run(self, args: list[str], cwd: Path = Path("."), timeout: float = 60, input: bytes | None = None,
            env: dict | None = None) -> subprocess.CompletedProcess | None:
        """The completed process, or None after recording why Pandoc is blocked (launch error, timeout or
        nonzero exit). Callers never catch tool errors themselves."""
        if not self.ok:
            return None
        r, why = _launch([self.path, *args], cwd, timeout, input, env)
        if why:
            self.blocked = why
        return r

    def run_json(self, args: list[str], input: bytes, timeout: float = 60):
        r = self.run(args, timeout=timeout, input=input)
        if r is None:
            return None
        try:
            return json.loads(r.stdout)
        except ValueError as exc:
            self.blocked = f"Pandoc at {self.path} produced unreadable JSON: {exc}. Run `maliang doctor`."
            return None


def _launch(argv: list[str], cwd: Path, timeout: float, input: bytes | None = None,
            env: dict | None = None) -> tuple[subprocess.CompletedProcess | None, str | None]:
    try:
        r = bounded.run(argv, cwd=cwd, timeout=timeout, input=input, env=env)
    except Exception as exc:  # OSError, BoundedTimeout, ValueError from Popen, ...: all mean "blocked"
        return None, f"Could not run Pandoc at {argv[0]}: {exc}. Run `maliang doctor`."
    if r.returncode != 0:
        err = r.stderr.decode(errors="replace").strip()[:200]
        return None, f"Pandoc at {argv[0]} exited with status {r.returncode}: {err or '(no output)'}. " \
                     "Run `maliang doctor`."
    return r, None


def probe(path: str | None, sha256: str | None = None, version: str | None = None,
          timeout: float | None = None) -> Pandoc:
    """The one Pandoc probe. Resolves the invoked path to its real target, checks the frozen hash, then launches
    `pandoc --version` under a timeout and requires it to identify as the frozen Pandoc. Any failure, of any
    kind, yields a blocked Pandoc whose diagnostic names the path."""
    if not path:
        return Pandoc()

    def blocked(why: str) -> Pandoc:
        return Pandoc(blocked=f"Pandoc at {path} is unusable: {why}. Run `maliang doctor`.")

    try:
        target = os.path.realpath(path)
        if not os.path.isfile(target):
            return blocked(f"its target {target} does not exist")
        if not (os.access(path, os.X_OK) and os.access(target, os.X_OK)):
            return blocked("it is not executable")
        if sha256 and sha_file(target) != sha256:
            return blocked("its hash differs from the one frozen by `maliang doctor`")
        r, why = _launch([path, "--version"], Path("."), timeout or PROBE_TIMEOUT)
        if why:
            return Pandoc(blocked=why)
        # Pandoc names itself after argv[0] on the first line; its banner always links pandoc.org.
        out = r.stdout.decode(errors="replace")
        m = re.match(r"\s*\S+\s+(\d+(?:\.\d+)+)", out)
        if not m or "pandoc.org" not in out:
            return blocked("`--version` does not identify Pandoc")
        if version and m.group(1) != version:
            return blocked(f"it reports version {m.group(1)}, not the frozen {version}")
        return Pandoc(path=path, blocked=None, version=tuple(map(int, m.group(1).split("."))))
    except Exception as exc:
        return blocked(repr(exc))


def probe_pandoc(home: StatePaths) -> Pandoc:
    """Probe the Pandoc frozen by `maliang doctor`, now. Never cache the result."""
    record = _load_record(home)
    if record.blocked:
        return Pandoc(blocked=record.blocked, record_sha=record.sha256)
    rec = record.data.get("pandoc")
    if not isinstance(rec, dict) or not all(isinstance(rec.get(k), str) and rec[k]
                                           for k in ("path", "sha256", "version")):
        return Pandoc(blocked=f"Invalid Pandoc entry in {home.tools_path}. Run `maliang doctor`.",
                      record_sha=record.sha256)
    pandoc = probe(rec["path"], rec["sha256"], rec["version"])
    pandoc.record_sha = record.sha256
    return pandoc


def as_pandoc(p: "Pandoc | str | None") -> Pandoc:
    return p if isinstance(p, Pandoc) else probe(p)


def pdf_engine(home: StatePaths) -> tuple[str, str] | None:
    rec = load(home).get("pdf_engine")
    path = _verified(rec)
    return (rec["name"], path) if path else None


def pdf_args(engine: tuple[str, str]) -> list[str]:
    name, path = engine
    args = [f"--pdf-engine={path}"]
    if name == "tectonic":
        args.append("--pdf-engine-opt=--untrusted")
    else:
        args += ["--pdf-engine-opt=-no-shell-escape", "--pdf-engine-opt=-halt-on-error"]
    return args
