"""Shared report and exit status for the standalone validator contract."""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from enum import IntEnum
from importlib.metadata import version
from pathlib import Path
from tempfile import NamedTemporaryFile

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


def input_files(path: Path, kind: str, exclude: Path | None = None) -> dict[str, str]:
    try:
        if kind == "directory" and path.is_dir():
            return directory_files(path, exclude)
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

    def write(self, path: Path, *, out_files: dict[str, str] | None = None, out_dir: Path | None = None) -> None:
        """Atomically replace `path` (temp file in its directory, mode 0600, then rename): a previous report
        there is either kept or replaced, never deleted. Outputs are `out_files`, or the files under `out_dir`
        with this report excluded (the contract's directory digest rule)."""
        if out_files is None and out_dir is not None and out_dir.is_dir():
            out_files = directory_files(out_dir.resolve(), exclude=path.parent.resolve() / path.name)
        temp = write_temp(path.parent, self.serialize(out_files))
        try:
            temp.replace(path)
        finally:
            temp.unlink(missing_ok=True)


def write_temp(directory: Path, text: str) -> Path:
    """Write `text` to a new hidden file in `directory`, ready to be renamed into place."""
    directory.mkdir(parents=True, exist_ok=True)
    stream = NamedTemporaryFile(dir=directory, prefix=".mrmaliang-", delete=False, mode="w", encoding="utf-8")
    temp = Path(stream.name)
    try:
        with stream:
            stream.write(text)
    except BaseException:
        temp.unlink(missing_ok=True)
        raise
    return temp
