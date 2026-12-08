"""Locate the validator contract shipped with this package.

The contract itself is pure data in this directory: validators.json,
schemas/*.schema.json and examples/*.json. Consumers such as MalaClaw read
those files from a plain directory (this installed package directory, a
checkout or a vendored copy) and never need to import mrmaliang. These helpers
are a convenience for Python callers only.
"""
from __future__ import annotations

from importlib.resources import files
from pathlib import Path

_PACKAGE = __name__


def contract_dir() -> Path:
    """Directory that holds validators.json, schemas/ and examples/."""
    root = files(_PACKAGE)
    if not isinstance(root, Path):
        # A zip or other non-filesystem install: there is no stable directory
        # to hand out, so say so instead of returning a temporary path.
        raise RuntimeError(
            f"the mrmaliang contract is not on the filesystem ({root!r}); "
            "read it with importlib.resources.files('mrmaliang.contract')"
        )
    return root


def manifest_path() -> Path:
    """Path of validators.json."""
    return contract_dir() / "validators.json"


def report_schema_path() -> Path:
    """Path of the validator report JSON Schema."""
    return contract_dir() / "schemas" / "validator-report.schema.json"


def manifest_schema_path() -> Path:
    """Path of the validators.json JSON Schema."""
    return contract_dir() / "schemas" / "validators-manifest.schema.json"
