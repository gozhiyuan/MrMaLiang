"""MrMaLiang's own validation result. Free of MalaClaw so every deterministic module imports without it."""

from __future__ import annotations

from dataclasses import dataclass, field


@dataclass
class Validation:
    """Outcome of an output-contract validator.

    It carries the three fields MalaClaw's supervisor reads (`ok`, `problems`, `partial`), so a job whose
    persisted spec names `mrmaliang.validate:<name>_validator` keeps working unchanged. The spec string is
    part of MalaClaw's `spec_hash`, which deduplicates completed runs, so it must not move."""
    ok: bool
    problems: list[str] = field(default_factory=list)
    partial: bool = False
