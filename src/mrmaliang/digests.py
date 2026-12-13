"""Content identities that do not depend on the checkout or artifact location."""

from __future__ import annotations

import hashlib
import os
from collections.abc import Mapping
from pathlib import Path
from stat import S_ISREG


def file_sha256(path: Path | str) -> str:
    with open(path, "rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def _lidentity(path: Path | None) -> tuple[int, int] | None:
    """The (device, inode) of `path` itself, not following a final symlink; None if absent."""
    if path is None:
        return None
    try:
        st = os.lstat(path)
    except OSError:
        return None
    return st.st_dev, st.st_ino


def directory_files(root: Path, exclude: Path | None = None) -> dict[str, str]:
    """Sorted relative file names and digests, raising on unreadable entries. `exclude` (the current report)
    is skipped by name and by filesystem identity, so a case variant or other alias of its path still names it."""
    resolved = root.resolve()
    excluded = _lidentity(exclude)

    def raise_walk_error(error: OSError) -> None:
        raise error

    files = {}
    for directory, _, names in root.walk(on_error=raise_walk_error):
        for name in names:
            path = directory / name
            if path == exclude or (excluded is not None and _lidentity(path) == excluded):
                continue
            rel = path.relative_to(root).as_posix()
            if "\\" in rel or "\n" in rel or "\r" in rel:
                raise ValueError(f"File name cannot be represented in the report: {rel!r}")
            target = path.resolve()
            if not target.is_relative_to(resolved) or not S_ISREG(path.stat().st_mode):
                raise ValueError(f"Expected a regular file within {root}: {rel}")
            files[rel] = file_sha256(path)
    return dict(sorted(files.items()))


def directory_sha256(files: Mapping[str, str]) -> str:
    """Hash sorted UTF-8 names framed by their lengths, followed by raw file hashes."""
    digest = hashlib.sha256()
    for encoded, sha in sorted((name.encode("utf-8", "surrogateescape"), sha) for name, sha in files.items()):
        digest.update(len(encoded).to_bytes(8, "big"))
        digest.update(encoded)
        digest.update(bytes.fromhex(sha))
    return digest.hexdigest()
