"""Bounded subprocess execution for host renderers (pandoc, TeX, matplotlib)."""

from __future__ import annotations

import os
import resource
import signal
import subprocess
from pathlib import Path


class BoundedTimeout(Exception):
    pass


def _limits(mem_bytes: int, fsize_bytes: int):
    def apply():
        for res, val in ((resource.RLIMIT_AS, mem_bytes), (resource.RLIMIT_FSIZE, fsize_bytes)):
            try:
                resource.setrlimit(res, (val, val))
            except (ValueError, OSError):
                pass  # e.g. RLIMIT_AS is not enforceable on macOS
    return apply


def run(argv: list[str], cwd: Path, timeout: float = 120, mem_bytes: int = 2 << 30,
        fsize_bytes: int = 200 << 20, env: dict | None = None, input: bytes | None = None
        ) -> subprocess.CompletedProcess:
    p = subprocess.Popen(argv, cwd=cwd, env={**os.environ, **(env or {})}, stdin=subprocess.PIPE,
                         stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True,
                         preexec_fn=_limits(mem_bytes, fsize_bytes))
    try:
        out, err = p.communicate(input=input, timeout=timeout)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        p.communicate()
        raise BoundedTimeout(f"{argv[0]} exceeded {timeout}s")
    return subprocess.CompletedProcess(argv, p.returncode, out, err)
