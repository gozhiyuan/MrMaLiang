"""The `maliang` console script. It runs the native CLI, which needs MalaClaw (`mrmaliang[native]`); without
it, it says so instead of failing with an import traceback. Deterministic modules never need MalaClaw."""

from __future__ import annotations

import sys

MISSING = ("maliang: the native CLI needs MalaClaw, which is not installed.\n"
           "Install the native extra, for example `pip install 'mrmaliang[native]'`.\n")


def main(argv: list[str] | None = None) -> int:
    try:
        import malaclaw  # noqa: F401
    except ModuleNotFoundError as exc:
        if exc.name != "malaclaw":
            raise
        sys.stderr.write(MISSING)
        return 3  # blocked: an environment problem, as in the native CLI's own exit codes
    from .cli import main as cli_main

    return cli_main(argv)
