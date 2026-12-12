"""Accepted-content policy: no raw content, no external images, no dangerous TeX, sanitised SVG."""

from __future__ import annotations

import json
import re
import xml.etree.ElementTree as ET
from pathlib import Path

from . import tools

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


def _ast(md: str, pandoc: "tools.Pandoc | str | None") -> dict | None:
    pandoc = tools.as_pandoc(pandoc)
    ast = pandoc.run_json(["-f", "markdown", "-t", "json"], input=md.encode())
    if pandoc.ok and (not isinstance(ast, dict) or not isinstance(ast.get("blocks"), list)):
        pandoc.blocked = f"Pandoc at {pandoc.path} did not return a document AST. Run `maliang doctor`."
        return None
    return ast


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


def _has_unsafe_image(node, root) -> bool:
    found: list[str] = []

    def look(n):
        if n.get("t") == "Image" and not safe_asset_path(_image_target(n), root):
            found.append(_image_target(n))
        return None

    _walk(node, look)
    return bool(found)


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


ATTR_NODES = {"Link": 0, "Image": 0, "Span": 0, "Div": 0, "Code": 0, "CodeBlock": 0, "Header": 1, "Table": 0,
              "Figure": 0}
SAFE_ID = re.compile(r"^[A-Za-z0-9_:.-]*$")
SAFE_CLASS = re.compile(r"^[A-Za-z0-9_-]+$")
SAFE_LINK = re.compile(r"^(https?://|mailto:|#)", re.I)


def _attr_problems(attr) -> list[str]:
    ident, classes, keyvals = attr
    out = []
    if keyvals:
        out.append("attributes " + ", ".join(k for k, _ in keyvals))
    if not SAFE_ID.match(ident or ""):
        out.append(f"identifier {ident!r}")
    out += [f"class {c!r}" for c in classes if not SAFE_CLASS.match(c)]
    return out


def _clean_attr(attr):
    ident, classes, _ = attr
    return [ident if SAFE_ID.match(ident or "") else "", [c for c in classes if SAFE_CLASS.match(c)], []]


def _node_problems(n: dict, root) -> list[str]:
    t, c, out = n.get("t"), n.get("c"), []
    if t in ("RawBlock", "RawInline"):
        out.append(f"raw {c[0]} content is not allowed: {c[1][:60]!r}")
    if t in ATTR_NODES:
        out += [f"{t}: {p}" for p in _attr_problems(c[ATTR_NODES[t]])]
    if t == "Image" and not safe_asset_path(_image_target(n), root):
        out.append(f"image outside assets/: {_image_target(n)}")
    if t == "Link" and not SAFE_LINK.match(c[2][0] or ""):
        out.append(f"link target not allowed: {c[2][0][:60]}")
    return out


def markdown_problems(md: str, pandoc: "tools.Pandoc | str | None", root: Path | None = None) -> list[str] | None:
    """Content-policy violations in the pandoc AST: raw content, executable/unknown attributes,
    unsafe link targets and images outside the version's assets/. None when Pandoc is blocked
    (`pandoc.blocked` says why)."""
    pandoc = tools.as_pandoc(pandoc)
    doc = _ast(md, pandoc)
    if doc is None:
        return None
    problems: list[str] = []

    def look(n):
        problems.extend(_node_problems(n, root))
        return None

    _walk(doc, look)
    return problems


def strip_raw(md: str, pandoc: "tools.Pandoc | str | None", root: Path | None = None) -> str | None:
    """Rewrite the document so it satisfies the policy: raw nodes removed, attribute key-values dropped,
    unsafe ids/classes removed, unsafe links reduced to their text, unsafe images replaced by a note.
    None when Pandoc is blocked."""
    pandoc = tools.as_pandoc(pandoc)
    removed = {"t": "Str", "c": "(removed: raw content)"}

    def fix(n):
        t, c = n.get("t"), n.get("c")
        if t == "RawBlock":
            return {"t": "Para", "c": [removed]}
        if t == "RawInline":
            return removed
        # Pandoc >= 3 wraps a lone image in a Figure block. Without its image a Figure can only be written
        # back to Markdown as raw HTML, so the whole block is replaced.
        if t == "Figure" and _has_unsafe_image(c, root):
            return {"t": "Para", "c": [{"t": "Str", "c": "(removed: image outside assets)"}]}
        if t == "Image" and not safe_asset_path(_image_target(n), root):
            return {"t": "Str", "c": "(removed: image outside assets)"}
        if t == "Link" and not SAFE_LINK.match(c[2][0] or ""):
            return {"t": "Span", "c": [["", [], []], _walk(c[1], fix)]}
        if t in ATTR_NODES:
            c = list(c)
            c[ATTR_NODES[t]] = _clean_attr(c[ATTR_NODES[t]])
            return {"t": t, "c": [_walk(x, fix) for x in c]}
        return None

    doc = _ast(md, pandoc)
    if doc is None:
        return None
    r = pandoc.run(["-f", "json", "-t", "markdown"], input=json.dumps(_walk(doc, fix)).encode())
    return None if r is None else r.stdout.decode()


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
_CITE_GROUP = re.compile(r"(\[[^\[\]{}<>|`]*@[^\[\]{}<>|`]*\])(?!\s*[\[({])")
_ACTIVE = set("\\`*_{}[]<>#!|~^&")  # escaping [ ] already defuses link syntax; ( ) stay readable


def _escape_plain(text: str) -> str:
    out = []
    for ch in text:
        if ch == "<":
            out.append("&lt;")
        elif ch == ">":
            out.append("&gt;")
        elif ch in _ACTIVE:
            out.append("\\" + ch)
        else:
            out.append(ch)
    return "".join(out)


def escape_text(text: str) -> str:
    """Escape asset-derived text (captions, cells) for pandoc Markdown.

    The supported subset is plain text plus pandoc citation groups (`[@key, loc]`), label references
    (`@fig:x`) and inline math (`$...$`). Every other Markdown construct — links, attributes, HTML,
    raw TeX, emphasis, table syntax — renders literally. Inline math with denied TeX becomes code.
    """
    out = []
    for i, part in enumerate(_MATH_SPAN.split(str(text))):
        if i % 2 == 1:
            out.append(part if not math_problems(part) else "`" + part.replace("`", "") + "`")
            continue
        for j, piece in enumerate(_CITE_GROUP.split(part)):
            out.append(piece if j % 2 == 1 else _escape_plain(piece))
    return "".join(out)
