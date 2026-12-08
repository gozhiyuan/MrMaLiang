"""State locations MrMaLiang's deterministic modules read and write, without depending on MalaClaw.

`StatePaths` is the interface: any object with these three attributes. MalaClaw's `Home` already has them
with the same layout, so the native app passes its `Home` unchanged. Standalone callers use `LocalPaths`."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Protocol


class StatePaths(Protocol):
    @property
    def root(self) -> Path: ...  # attestations.jsonl, resolutions.json, checks/

    @property
    def tools_path(self) -> Path: ...  # the tool record frozen by `maliang doctor`

    @property
    def exports(self) -> Path: ...  # exports/<run>/v<N>/


@dataclass(frozen=True)
class LocalPaths:
    """A state directory laid out like MalaClaw's `Home`, for use without MalaClaw installed."""
    root: Path

    @property
    def tools_path(self) -> Path:
        return self.root / "tools.json"

    @property
    def exports(self) -> Path:
        return self.root / "exports"
