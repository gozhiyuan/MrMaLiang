"""Per-snapshot manuscript inventory: sections, sentences, citation occurrences, labels, assets.

IDs are ordinal within one snapshot (`s:<n>`, `cite:<n>`); nothing semantic is carried across snapshots.
"""

from __future__ import annotations

import hashlib
import json
import re
import unicodedata
from dataclasses import asdict, dataclass, field

LABEL_PREFIXES = ("sec", "fig", "tbl", "eq")
CITE_GROUP_RE = re.compile(r"\[([^\[\]]*@[^\[\]]*)\]")
LABEL_REF_RE = re.compile(r"(?<![\w@])@((?:sec|fig|tbl|eq):[\w.\-À-ɏ]+)")
BARE_CITE_RE = re.compile(r"(?<![\w@\[])@([A-Za-z0-9_][\w\-]*)\b(?!:)")
KEY_IN_GROUP_RE = re.compile(r"-?@([A-Za-z0-9_][\w\-.]*)(?::[\w.\-]+)?")
HEADING_RE = re.compile(r"^(#{1,6})\s+(.*?)\s*(?:\{#([^}\s]+)\})?\s*$")
EQ_LABEL_RE = re.compile(r"\{#eq:([^}\s]+)\}")
FIG_RE = re.compile(r"^\s*\{\{figure:([\w\-]+)\}\}\s*$")
TBL_RE = re.compile(r"^\s*\{\{table:([\w\-]+)\}\}\s*$")
CAPTION_RE = re.compile(r"^:\s+(.*?)\s*(?:\{#tbl:([^}\s]+)\})?\s*$")
LIST_RE = re.compile(r"^\s*(?:[-*+]|\d+[.)])\s+(.*)$")
ABBREVIATIONS = ["e.g.", "i.e.", "et al.", "Figs.", "Fig.", "Eqs.", "Eq.", "Sec.", "pp.", "p.", "ll.", "vs.",
                 "cf.", "approx.", "Dr.", "Mr.", "Ms.", "No.", "Tab.", "etc.", "Ref.", "Refs."]
SPLIT_RE = re.compile(r"(?<=[.!?])\s+(?=[A-Z0-9\[(\"“\u00C0-\u024F\x00\x02])")


@dataclass
class Citation:
    id: str
    sentence_id: str
    key: str
    locator: str | None


@dataclass
class Sentence:
    id: str
    section: str
    text: str
    text_sha: str
    kind: str  # sentence | list_item | table_row | caption
    location: str = ""  # manuscript.md:<line> or assets/<...>#caption|#row<i>


@dataclass
class Items:
    sections: list[dict] = field(default_factory=list)
    sentences: list[Sentence] = field(default_factory=list)
    citations: list[Citation] = field(default_factory=list)
    figures: list[str] = field(default_factory=list)
    tables: list[str] = field(default_factory=list)
    equations: list[str] = field(default_factory=list)
    label_refs: list[tuple[str, str]] = field(default_factory=list)
    defined_labels: list[str] = field(default_factory=list)
    diagnostics: list[str] = field(default_factory=list)
    placeholders: list[str] = field(default_factory=list)  # fig:x / tbl:x inserted via {{...}}

    def to_json(self) -> dict:
        d = asdict(self)
        d["label_refs"] = [list(x) for x in self.label_refs]
        return d

    def sha(self) -> str:
        return hashlib.sha256(json.dumps(self.to_json(), sort_keys=True).encode()).hexdigest()

    def sentence(self, sid: str) -> Sentence:
        for s in self.sentences:
            if s.id == sid:
                return s
        raise KeyError(sid)


def slug(text: str) -> str:
    text = unicodedata.normalize("NFC", text).lower()
    text = re.sub(r"[^\w\s-]", "", text)
    return re.sub(r"[\s_]+", "-", text).strip("-") or "section"


def parse_locator(loc: str | None) -> dict:
    if loc is None or not loc.strip():
        return {"kind": "none"}
    loc = loc.strip()
    m = re.fullmatch(r"(?:pp?\.|pages?)\s*(\d+)(?:\s*[-–]\s*(\d+))?", loc)
    if m:
        return {"kind": "page", "start": int(m.group(1)), "end": int(m.group(2) or m.group(1))}
    m = re.fullmatch(r"(?:ll?\.|lines?)\s*(\d+)(?:\s*[-–]\s*(\d+))?", loc)
    if m:
        return {"kind": "lines", "start": int(m.group(1)), "end": int(m.group(2) or m.group(1))}
    m = re.fullmatch(r"([\w./\-]+\.[\w]+|[\w./\-]+/[\w.\-]+)(?::(\d+)(?:\s*[-–]\s*(\d+))?)?", loc)
    if m:
        start = int(m.group(2)) if m.group(2) else None
        end = int(m.group(3)) if m.group(3) else start
        return {"kind": "repo", "path": m.group(1), "start": start, "end": end}
    return {"kind": "other", "text": loc}


# A keyless group part that is clearly a locator (`path.ext:12`, `p. 3`, `ll. 4-5`) continues the previous key.
CONTINUATION_RE = re.compile(r"^(?:[\w./-]+\.\w+:\d|(?:pp?|ll?|sec|§)\.?\s*\d)", re.I)


def _cites_in_group(group: str) -> list[tuple[str, str | None]]:
    out = []
    for part in group.split(";"):
        m = KEY_IN_GROUP_RE.search(part)
        if not m and out:
            key, previous = out[-1]
            locator = part.strip()
            if CONTINUATION_RE.match(locator) or (
                parse_locator(previous)["kind"] == "repo" and parse_locator(locator)["kind"] == "repo"
            ):
                out.append((key, locator))
                continue
        if not m or part[m.start():].startswith(tuple(f"@{p}:" for p in LABEL_PREFIXES)):
            continue
        rest = part[m.end():].strip()
        loc = rest[1:].strip() if rest.startswith(",") else (rest or None)
        out.append((m.group(1), loc or None))
    return out


def _split_sentences(text: str) -> list[str]:
    protected: list[str] = []

    def keep(m):
        protected.append(m.group(0))
        return f"\x00{len(protected) - 1}\x01"

    t = CITE_GROUP_RE.sub(keep, text)
    t = re.sub(r"\$[^$]+\$", keep, t)
    for i, ab in enumerate(ABBREVIATIONS):
        t = re.sub(r"(?<![\w])" + re.escape(ab), lambda m, i=i: f"\x02{i}\x03", t)
    parts = [p.strip() for p in SPLIT_RE.split(t) if p.strip()]

    def restore(s: str) -> str:
        s = re.sub(r"\x02(\d+)\x03", lambda m: ABBREVIATIONS[int(m.group(1))], s)
        return re.sub(r"\x00(\d+)\x01", lambda m: protected[int(m.group(1))], s)

    return [restore(p) for p in parts]


def _fmt(v) -> str:
    return str(int(v)) if isinstance(v, float) and v.is_integer() else str(v)


def inventory(md: str, out_dir=None) -> Items:
    """Inventory the manuscript and, when `out_dir` is given, the captions and table rows of the assets
    its placeholders insert, so every delivered statement and citation has an item."""
    it = Items()
    section = "sec:_front"
    used_slugs: dict[str, int] = {}
    counter = {"s": 0, "cite": 0, "eq": 0}
    para: list[str] = []
    pending_list: list[str] = []

    def add(text: str, kind: str, location: str = "") -> None:
        text = " ".join(text.split())
        if not text:
            return
        counter["s"] += 1
        sid = f"s:{counter['s']}"
        it.sentences.append(Sentence(sid, section, text, hashlib.sha256(text.encode()).hexdigest()[:16], kind,
                                     location or f"manuscript.md:{pos['line']}"))
        for g in CITE_GROUP_RE.finditer(text):
            for key, loc in _cites_in_group(g.group(1)):
                counter["cite"] += 1
                it.citations.append(Citation(f"cite:{counter['cite']}", sid, key, loc))
        outside = CITE_GROUP_RE.sub(" ", text)
        for m in BARE_CITE_RE.finditer(outside):
            counter["cite"] += 1
            it.citations.append(Citation(f"cite:{counter['cite']}", sid, m.group(1), None))
        for m in LABEL_REF_RE.finditer(text):
            it.label_refs.append((sid, m.group(1).rstrip(".")))

    pos = {"line": 1, "para": 1, "list": 1}

    def flush_para():
        if para:
            pos["line"] = pos["para"]
            for s in _split_sentences(" ".join(para)):
                add(s, "sentence")
            para.clear()

    def flush_list():
        if pending_list:
            pos["line"] = pos["list"]
            add(" ".join(pending_list), "list_item")
            pending_list.clear()

    def asset_items(label: str) -> None:
        if out_dir is None:
            return
        from pathlib import Path

        from .assets import load

        a = load(Path(out_dir), label)
        sub = "figures" if a.kind == "figure" else "tables"
        if a.problems:
            it.diagnostics.append(f"{label}: content could not be fully inventoried ({'; '.join(a.problems)})")
        if a.caption:
            add(a.caption, "caption", f"assets/{sub}/{a.id}/spec.json#caption")
        if a.kind == "table":
            for i, row in enumerate(a.rows):
                add("; ".join(f"{h}: {_fmt(row[h])}" for h in a.header), "table_row",
                    f"assets/tables/{a.id}/table.csv#row{i}")

    lines = md.splitlines()
    i = 0
    fence = None
    while i < len(lines):
        line = lines[i]
        stripped = line.strip()
        pos["line"] = i + 1
        if fence:
            if stripped.startswith(fence):
                fence = None
            i += 1
            continue
        if stripped.startswith(("```", "~~~")):
            flush_para(); flush_list()
            fence = stripped[:3]
            i += 1
            continue
        if stripped.startswith("$$"):
            flush_para(); flush_list()
            block = [line]
            if not (stripped.count("$$") >= 2):
                while i + 1 < len(lines):
                    i += 1
                    block.append(lines[i])
                    if "$$" in lines[i]:
                        break
            m = EQ_LABEL_RE.search(" ".join(block))
            counter["eq"] += 1
            label = m.group(1) if m else f"_{counter['eq']}"
            it.equations.append(label)
            if m:
                it.defined_labels.append(f"eq:{label}")
            i += 1
            continue
        h = HEADING_RE.match(line)
        if h:
            flush_para(); flush_list()
            label = h.group(3)
            if label and label.startswith("sec:"):
                sid = label
            else:
                base = slug(h.group(2))
                n = used_slugs.get(base, 0) + 1
                used_slugs[base] = n
                sid = f"sec:{base}" if n == 1 else f"sec:{base}-{n}"
            section = sid
            it.sections.append({"id": sid, "level": len(h.group(1)), "title": h.group(2),
                                "labelled": bool(label)})
            it.defined_labels.append(sid)
            i += 1
            continue
        if not stripped:
            flush_para(); flush_list()
            i += 1
            continue
        if (m := FIG_RE.match(line)) or (m2 := TBL_RE.match(line)):
            flush_para(); flush_list()
            if m:
                it.figures.append(m.group(1)); it.defined_labels.append(f"fig:{m.group(1)}")
                it.placeholders.append(f"fig:{m.group(1)}")
                asset_items(f"fig:{m.group(1)}")
            else:
                it.tables.append(m2.group(1)); it.defined_labels.append(f"tbl:{m2.group(1)}")
                it.placeholders.append(f"tbl:{m2.group(1)}")
                asset_items(f"tbl:{m2.group(1)}")
            i += 1
            continue
        if stripped.startswith("|"):
            flush_para(); flush_list()
            if not re.fullmatch(r"\|[\s:\-|]+\|?", stripped):
                cells = [c.strip() for c in stripped.strip("|").split("|")]
                add(" | ".join(cells), "table_row")
            i += 1
            continue
        c = CAPTION_RE.match(line)
        if c:
            flush_para(); flush_list()
            if c.group(2):
                it.tables.append(c.group(2)); it.defined_labels.append(f"tbl:{c.group(2)}")
            add(c.group(1), "caption")
            i += 1
            continue
        lm = LIST_RE.match(line)
        if lm:
            flush_para(); flush_list()
            pos["list"] = i + 1
            pending_list.append(lm.group(1))
            i += 1
            continue
        if pending_list and line.startswith((" ", "\t")):
            pending_list.append(stripped)
            i += 1
            continue
        flush_list()
        if not para:
            pos["para"] = i + 1
        para.append(stripped.lstrip("> ").strip())
        i += 1
    flush_para(); flush_list()
    return it
