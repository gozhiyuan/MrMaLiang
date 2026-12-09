"""Locator resolution: turn a citation locator into verified source text. Pure code, free of MalaClaw."""

from __future__ import annotations

import re
from pathlib import Path
from typing import TYPE_CHECKING

from .items import parse_locator

if TYPE_CHECKING:  # sources imports pdf_pages from here
    from .sources import Bundle


def pdf_pages(text: str, expected: int | None = None) -> dict[int, str]:
    parts = re.split(r"(?m)^<<page (\d+)>>\n", text)
    numbers = [int(number) for number in parts[1::2]]
    if expected is not None and (len(numbers) != expected or any(n != i for i, n in enumerate(numbers, 1))):
        raise ValueError("PDF extraction has ambiguous page markers")
    return dict(zip(numbers, parts[2::2]))


def locator_excerpt(bundle: Bundle, key: str, loc: str | None) -> str:
    """Resolve a concrete locator to nonempty text from a verified bundle file."""
    if key not in bundle.keys():
        raise ValueError(f"unknown citation key @{key}")
    e = bundle.entry(key)
    if e.extraction == "failed":
        raise ValueError(f"cited source {key} has no text ({'; '.join(e.problems)})")
    if loc is not None and not isinstance(loc, str):
        raise ValueError(f"locator for {key} must be text")
    p = parse_locator(loc)
    kind = p["kind"]
    if kind == "none":
        raise ValueError(f"missing locator for @{key}")
    if kind == "page":
        if e.pages is None:
            raise ValueError(f"page locator '{loc}' on non-paged source {key}")
        if not (1 <= p["start"] <= p["end"] <= e.pages):
            raise ValueError(f"locator '{loc}' out of range for {key} ({e.pages} pages)")
        pages = pdf_pages(bundle.verified_text(bundle.text_path(key)), expected=e.pages)
        excerpt = "\n".join(pages[n] for n in range(p["start"], p["end"] + 1))
    elif kind == "lines":
        if e.lines is None:
            raise ValueError(f"line locator '{loc}' on source {key} without lines")
        excerpt = _line_excerpt(bundle, bundle.text_path(key), p, loc, key)
    elif kind == "repo":
        if e.kind != "repo":
            raise ValueError(f"code locator '{loc}' on non-repository source {key}")
        if p["start"] is None:
            raise ValueError(f"repository locator '{loc}' requires a line range")
        path = bundle.repo_path(p["path"])
        if path is None:
            raise ValueError(f"repository path {p['path']} not in pinned snapshot")
        excerpt = _line_excerpt(bundle, path, p, loc, p["path"])
    else:
        raise ValueError(f"unrecognised locator '{loc}' for {key}")
    if not excerpt.strip():
        raise ValueError(f"locator '{loc}' has no text for {key}")
    return excerpt


def _line_excerpt(bundle: Bundle, path: Path, bounds: dict, loc: str, source: str) -> str:
    lines = bundle.verified_text(path).splitlines()
    start, end = bounds["start"], bounds["end"]
    if not (1 <= start <= end <= len(lines)):
        raise ValueError(f"locator '{loc}' out of range for {source} ({len(lines)} lines)")
    return "\n".join(lines[start - 1:end])


def locator_problem(bundle: Bundle, key: str, loc: str | None) -> str | None:
    """None if the locator resolves to nonempty verified text; otherwise a message."""
    try:
        locator_excerpt(bundle, key, loc)
    except ValueError as exc:
        return str(exc)
    return None
