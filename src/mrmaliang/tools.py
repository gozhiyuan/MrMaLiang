"""Freeze external tool identities (`maliang doctor`). Builds use only the frozen binaries."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess

from malaclaw.home import Home

MIN_PANDOC = (2, 11)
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


def doctor(home: Home, pandoc_path: str | None = None) -> dict:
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


def load(home: Home) -> dict:
    try:
        return json.loads(home.tools_path.read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return {}


def _verified(rec: dict | None) -> str | None:
    path = rec.get("path") if rec else None
    if not path or not os.path.isfile(path) or not os.access(path, os.X_OK):
        return None
    try:
        return path if sha_file(path) == rec["sha256"] else None
    except OSError:
        return None


def pandoc(home: Home) -> str | None:
    return _verified(load(home).get("pandoc"))


def pdf_engine(home: Home) -> tuple[str, str] | None:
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
