"""Accepted-content policy: no raw content, no external images, no dangerous TeX, sanitised SVG."""

from __future__ import annotations

import json
import re
import xml.etree.ElementTree as ET
from pathlib import Path

from . import bounded

MATH_DENY = ["input", "include", "openin", "openout", "read", "write", "immediate", "catcode", "def", "edef",
             "gdef", "let", "csname", "newcommand", "renewcommand", "usepackage", "special", "directlua", "href",
             "url"]
MATH_DENY_RE = re.compile(r"\\(" + "|".join(MATH_DENY) + r")(?![A-Za-z])")

SVG_ELEMENTS = {"svg", "g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "text", "tspan",
                "title", "desc", "defs", "marker", "linearGradient", "radialGradient", "stop"}
SVG_NS = "http://www.w3.org/2000/svg"


class SvgRejected(Exception):
    pass


def math_problems(tex: str) -> list[str]:
    return sorted({"\\" + m.group(1) for m in MATH_DENY_RE.finditer(tex)}, key=tex.find)


def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def clean_svg(text: str) -> str:
    if re.search(r"<!(DOCTYPE|ENTITY)", text, re.I):
        raise SvgRejected("DOCTYPE/ENTITY declarations are not allowed")
    try:
        root = ET.fromstring(text)
    except ET.ParseError as e:
        raise SvgRejected(f"not well-formed XML: {e}") from None
    if _local(root.tag) != "svg":
        raise SvgRejected("root element must be <svg>")
    for el in root.iter():
        name = _local(el.tag)
        if name not in SVG_ELEMENTS:
            raise SvgRejected(f"element <{name}> is not allowed")
        for attr, val in el.attrib.items():
            a = _local(attr).lower()
            if a.startswith("on") or a == "href":
                raise SvgRejected(f"attribute {a} is not allowed")
            for u in re.findall(r"url\(([^)]*)\)", val, re.I):
                if not u.strip().strip("'\"").startswith("#"):
                    raise SvgRejected("external url() reference")
            if re.search(r"javascript:|@import|expression\(", val, re.I):
                raise SvgRejected("script-like attribute value")
    ET.register_namespace("", SVG_NS)
    return ET.tostring(root, encoding="unicode")


def _ast(md: str, pandoc: str) -> dict:
    r = bounded.run([pandoc, "-f", "markdown", "-t", "json"], cwd=Path("."), timeout=60, input=md.encode())
    if r.returncode != 0:
        raise ValueError(r.stderr.decode(errors="replace"))
    return json.loads(r.stdout)


def _walk(node, fn):
    if isinstance(node, dict):
        res = fn(node)
        if res is not None:
            return res
        return {k: _walk(v, fn) for k, v in node.items()}
    if isinstance(node, list):
        return [_walk(x, fn) for x in node]
    return node


def _image_target(node) -> str:
    return node["c"][2][0]


def safe_asset_path(target: str, root: Path | None) -> bool:
    """True only for a relative path that resolves inside <root>/assets without symlinks."""
    if not target or re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*:", target) or target.startswith(("/", "\\")):
        return False
    parts = Path(target).parts
    if ".." in parts or not parts or parts[0] != "assets":
        return False
    if root is None:
        return True
    assets_root = (Path(root) / "assets").resolve()
    p = Path(root) / target
    cur = Path(root)
    for part in parts:
        cur = cur / part
        if cur.is_symlink():
            return False
    try:
        p.resolve().relative_to(assets_root)
    except ValueError:
        return False
    return True


def markdown_problems(md: str, pandoc: str, root: Path | None = None) -> list[str]:
    problems: list[str] = []

    def look(n):
        t = n.get("t")
        if t in ("RawBlock", "RawInline"):
            problems.append(f"raw {n['c'][0]} content is not allowed: {n['c'][1][:60]!r}")
        elif t == "Image" and not safe_asset_path(_image_target(n), root):
            problems.append(f"image outside assets/: {_image_target(n)}")
        elif t == "Link" and n["c"][2][0].lower().startswith("file:"):
            problems.append(f"file: link not allowed: {n['c'][2][0]}")
        return None

    _walk(_ast(md, pandoc), look)
    return problems


def strip_raw(md: str, pandoc: str, root: Path | None = None) -> str:
    removed = {"t": "Str", "c": "(removed: raw content)"}

    def fix(n):
        t = n.get("t")
        if t == "RawBlock":
            return {"t": "Para", "c": [removed]}
        if t == "RawInline":
            return removed
        if t == "Image" and not safe_asset_path(_image_target(n), root):
            return {"t": "Str", "c": "(removed: image outside assets)"}
        return None

    doc = _walk(_ast(md, pandoc), fix)
    r = bounded.run([pandoc, "-f", "json", "-t", "markdown"], cwd=Path("."), timeout=60,
                    input=json.dumps(doc).encode())
    return r.stdout.decode()


DISPLAY_MATH_RE = re.compile(r"\$\$(.+?)\$\$(\s*\{#eq:[^}\s]+\})?", re.S)
INLINE_MATH_RE = re.compile(r"(?<!\$)\$([^$\n]+)\$(?!\$)")


def neutralize_math(md: str) -> str:
    """Render math containing denied TeX primitives as verbatim code so it never reaches TeX."""
    def display(m):
        if not math_problems(m.group(1)):
            return m.group(0)
        return "\n```\n" + m.group(1).strip() + "\n```\n"

    def inline(m):
        return m.group(0) if not math_problems(m.group(1)) else "`" + m.group(1) + "`"

    md = DISPLAY_MATH_RE.sub(display, md)
    return INLINE_MATH_RE.sub(inline, md)


_MATH_SPAN = re.compile(r"(\$[^$\n]+\$)")


def escape_text(text: str) -> str:
    """Escape asset-derived text (captions, cells) for pandoc Markdown.

    The supported rich subset is plain text plus pandoc citations (`[@key, loc]`), label references
    (`@fig:x`) and inline math (`$...$`). HTML, raw TeX and table syntax are rendered literally.
    Inline math with denied TeX primitives becomes code.
    """
    out = []
    for i, part in enumerate(_MATH_SPAN.split(str(text))):
        if i % 2 == 1:
            out.append(part if not math_problems(part) else "`" + part.replace("`", "") + "`")
        else:
            out.append(part.replace("\\", "\\\\").replace("<", "&lt;").replace(">", "&gt;")
                       .replace("|", "\\|").replace("`", "\\`"))
    return "".join(out)
