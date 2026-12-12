"""Shared report and exit status for the standalone validator contract."""

from __future__ import annotations

import json
import os
import secrets
from dataclasses import dataclass, field
from enum import IntEnum
from importlib.metadata import version
from pathlib import Path

from .digests import directory_files, directory_sha256, file_sha256


class Status(IntEnum):
    PASS = 0
    FAIL = 1
    INVALID = 2
    BLOCKED = 3
    ERROR = 4


class InvalidInput(Exception):
    pass


def digest_rows(name: str, files: dict[str, str]) -> list[dict[str, str]]:
    return [{"name": name, "path": path, "sha256": sha} for path, sha in files.items()]


def _utf8_names(files: dict[str, str]) -> dict[str, str]:
    """Report paths are UTF-8. A name that is not (on Linux it arrives as lone surrogates) cannot be written
    to the report or reproduced by a consumer, so the input is invalid rather than reported in a lossy form."""
    for rel in files:
        try:
            rel.encode("utf-8")
        except UnicodeEncodeError:
            raise ValueError(f"File name is not valid UTF-8 and cannot be represented in the report: "
                             f"{rel.encode('utf-8', 'surrogateescape')!r}") from None
    return files


def input_files(path: Path, kind: str, exclude: Path | None = None) -> dict[str, str]:
    try:
        if kind == "directory" and path.is_dir():
            return _utf8_names(directory_files(path, exclude))
        if kind == "file" and path.is_file():
            return {".": file_sha256(path)}
    except (OSError, ValueError) as exc:
        raise InvalidInput(f"Cannot read {path}: {exc}") from exc
    raise InvalidInput(f"Expected a readable {kind} at {path}")


@dataclass
class Report:
    entry: dict
    schema_version: str
    status: Status = Status.PASS
    tools: dict[str, str | None] = field(default_factory=dict)
    inputs: list[dict] = field(default_factory=list)
    directory_digests: list[dict] = field(default_factory=list)
    findings: list[dict] = field(default_factory=list)
    check_ids: list[str] = field(default_factory=list)
    partial: bool = False  # a producer published only some of its planned outputs

    def add_input(self, name: str, kind: str, files: dict[str, str]) -> None:
        self.inputs.extend(digest_rows(name, files))
        if kind == "directory":
            self.directory_digests.extend(digest_rows(name, {".": directory_sha256(files)}))

    def finding(self, check: str, message: str, status: Status = Status.PASS,
                *, claim_ref: str | None = None, source_ref: str | None = None) -> None:
        if check not in self.check_ids:
            self.check_ids.append(check)
        self.status = max(self.status, status)
        self.findings.append({"id": check, "severity": "info" if status == Status.PASS else "error",
                              "message": message, "claim_ref": claim_ref, "source_ref": source_ref})

    def warn(self, check: str, message: str, *, partial: bool = False,
             claim_ref: str | None = None, source_ref: str | None = None) -> None:
        """Record a warning that leaves the status alone. `partial` marks a producer's delivery partial."""
        if check not in self.check_ids:
            self.check_ids.append(check)
        self.partial = self.partial or partial
        self.findings.append({"id": check, "severity": "warning", "message": message,
                              "claim_ref": claim_ref, "source_ref": source_ref})

    def check(self, check: str, problems: list[str], success: str) -> None:
        if problems:
            for problem in problems:
                self.finding(check, problem, Status.FAIL)
        else:
            self.finding(check, success)

    def serialize(self, out_files: dict[str, str] | None = None) -> str:
        """The report JSON. `out_files` are the published outputs (relative path to sha256), if any."""
        outputs = []
        directories = self.directory_digests.copy()
        if out_files is not None:
            outputs = digest_rows("out_dir", out_files)
            directories.extend(digest_rows("out_dir", {".": directory_sha256(out_files)}))
        data = {"schema_version": self.schema_version, "validator": "mrmaliang", "version": version("mrmaliang"),
                "operation": self.entry["name"], "status": self.status.name.lower(), "tools": self.tools,
                "inputs": self.inputs, "directory_digests": directories,
                "findings": self.findings, "check_ids": self.check_ids, "outputs": outputs}
        if not self.entry["gate"]:
            data["delivery"] = "complete" if self.status == Status.PASS and not self.partial else "partial"
        return json.dumps(data, indent=2, sort_keys=True) + "\n"

    def write(self, dir_fd: int, name: str, *, out_files: dict[str, str] | None = None) -> None:
        """Atomically replace `name` in the open directory `dir_fd` (temp file, mode 0600, then rename): a
        previous report there is either kept or replaced, never deleted. There is no path-based variant."""
        write_at(dir_fd, name, self.serialize(out_files))


def write_at(dir_fd: int, name: str, text: str) -> None:
    """Atomically replace `name` in the open directory `dir_fd` with `text` (mode 0600), never following a
    path: the temp file is created and renamed relative to the descriptor."""
    data = text.encode("utf-8")
    while True:
        temp = f".mrmaliang-{secrets.token_hex(8)}"
        try:
            fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=dir_fd)
        except FileExistsError:
            continue
        break
    try:
        # The umask applies to O_CREAT's mode (0200 under umask 0400, 0000 under 0777): set 0600 exactly on
        # the descriptor before the rename publishes it.
        with os.fdopen(fd, "wb") as stream:
            os.fchmod(stream.fileno(), 0o600)
            stream.write(data)
        os.replace(temp, name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
    finally:
        try:
            os.unlink(temp, dir_fd=dir_fd)
        except FileNotFoundError:
            pass
