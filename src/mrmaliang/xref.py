"""Host-owned label and cross-reference rewriting, run before pandoc/citeproc.

Plain pandoc treats `@eq:x` as a missing citation and prints `{#eq:x}` literally, so author syntax is
rewritten to native anchors (`{#sec-x}`, `[]{#eq-x}`, `{#fig-x}`, `::: {#tbl-x}`) and numbered links.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field

from .items import HEADING_RE, slug

NAMES = {"sec": "Section", "fig": "Figure", "tbl": "Table", "eq": "Equation"}
REF = r"@((?:sec|fig|tbl|eq):[\w\-]+(?:\.[\w\-]+)*)"
GROUP_RE = re.compile(r"\[([^\[\]]*@[^\[\]]*)\]")
BARE_RE = re.compile(r"(?<![\w@\[])" + REF)
FIG_RE = re.compile(r"^\s*\{\{figure:([\w\-]+)\}\}\s*$")
TBL_RE = re.compile(r"^\s*\{\{table:([\w\-]+)\}\}\s*$")
EQ_LABEL_RE = re.compile(r"\s*\{#eq:([^}\s]+)\}\s*$")
CAPTION_RE = re.compile(r"^:\s+(.*?)\s*\{#tbl:([^}\s]+)\}\s*$")
CODE_SPAN_RE = re.compile(r"`[^`]*`")


@dataclass
class AssetIndex:
    figures: dict[str, dict] = field(default_factory=dict)  # id -> {"caption", "image"}
    tables: dict[str, dict] = field(default_factory=dict)   # id -> {"caption", "markdown"}


def anchor(label: str) -> str:
    return label.replace(":", "-", 1)


def _headings(md: str) -> list[tuple[int, str | None]]:
    levels, fence = [], None
    for line in md.splitlines():
        s = line.strip()
        if fence:
            fence = None if s.startswith(fence) else fence
            continue
        if s.startswith(("```", "~~~")):
            fence = s[:3]
            continue
        h = HEADING_RE.match(line)
        if h:
            levels.append((len(h.group(1)), h.group(3)))
    return levels


def _number(md: str) -> dict[str, str]:
    """Section/figure/table/equation numbers. A lone, unlabelled leading `#` heading above `##` sections is the
    document title: it is not numbered, and `##` sections count from 1."""
    heads = _headings(md)
    levels = [lvl for lvl, _ in heads]
    titled = (len(heads) > 1 and levels[0] == 1 and levels.count(1) == 1
              and not (heads[0][1] or "").startswith("sec:"))
    nums: dict[str, str] = {}
    counters = [0] * 6
    used: dict[str, int] = {}
    fig = tbl = eq = 0
    fence = None
    for line in md.splitlines():
        s = line.strip()
        if fence:
            fence = None if s.startswith(fence) else fence
            continue
        if s.startswith(("```", "~~~")):
            fence = s[:3]
            continue
        h = HEADING_RE.match(line)
        if h:
            lvl = len(h.group(1))
            if titled:
                if lvl == 1:
                    continue  # the title
                lvl -= 1
            counters[lvl - 1] += 1
            for k in range(lvl, 6):
                counters[k] = 0
            label = h.group(3)
            if not (label and label.startswith("sec:")):
                base = slug(h.group(2))
                used[base] = used.get(base, 0) + 1
                label = f"sec:{base}" if used[base] == 1 else f"sec:{base}-{used[base]}"
            nums[label] = ".".join(str(c) for c in counters[:lvl] if c) or "1"
        elif FIG_RE.match(line):
            fig += 1
            nums[f"fig:{FIG_RE.match(line).group(1)}"] = str(fig)
        elif TBL_RE.match(line) or CAPTION_RE.match(line):
            tbl += 1
            m = TBL_RE.match(line) or CAPTION_RE.match(line)
            nums[f"tbl:{m.group(1) if TBL_RE.match(line) else m.group(2)}"] = str(tbl)
        else:
            m = re.search(r"\{#eq:([^}\s]+)\}", line)
            if m and "$$" in line or (m and line.strip().startswith("{#eq:")):
                eq += 1
                nums[f"eq:{m.group(1)}"] = str(eq)
    return nums


def _link(label: str, nums: dict[str, str], problems: list[str], used: set[str]) -> str:
    if label not in nums:
        problems.append(f"undefined reference @{label}")
        return f"??({label})"
    used.add(label)
    return f"[{NAMES[label.split(':')[0]]} {nums[label]}](#{anchor(label)})"


def _rewrite_text(text: str, nums, problems, used) -> str:
    spans: list[str] = []

    def keep(m):
        spans.append(m.group(0))
        return f"\x00{len(spans) - 1}\x01"

    text = CODE_SPAN_RE.sub(keep, text)

    def group(m):
        parts = [p.strip() for p in m.group(1).split(";")]
        labels = [p for p in parts if re.fullmatch(REF, p)]
        cites = [p for p in parts if p not in labels]
        links = [_link(p[1:], nums, problems, used) for p in labels]
        if not labels:
            return m.group(0)
        if not cites:
            return ", ".join(links)
        return f"[{'; '.join(cites)}] ({', '.join(links)})"

    text = GROUP_RE.sub(group, text)
    text = BARE_RE.sub(lambda m: _link(m.group(1), nums, problems, used), text)
    return re.sub(r"\x00(\d+)\x01", lambda m: spans[int(m.group(1))], text)


def rewrite(md: str, assets: AssetIndex, *, asset_problems: list[str] | None = None) -> tuple[str, list[str]]:
    """The expanded Markdown and its cross-reference problems. With `asset_problems`, a figure or table
    placeholder that has no asset is recorded there instead of among the returned problems."""
    nums = _number(md)
    problems: list[str] = []
    missing = problems if asset_problems is None else asset_problems
    used: set[str] = set()
    out: list[str] = []
    used_slugs: dict[str, int] = {}
    lines = md.splitlines()
    fence = None
    i = 0
    while i < len(lines):
        line = lines[i]
        s = line.strip()
        if fence:
            out.append(line)
            fence = None if s.startswith(fence) else fence
            i += 1
            continue
        if s.startswith(("```", "~~~")):
            fence = s[:3]
            out.append(line)
            i += 1
            continue
        h = HEADING_RE.match(line)
        if h:
            label = h.group(3)
            if label and label.startswith("sec:"):
                out.append(f"{h.group(1)} {_rewrite_text(h.group(2), nums, problems, used)} {{#{anchor(label)}}}")
            else:
                base = slug(h.group(2))
                used_slugs[base] = used_slugs.get(base, 0) + 1
                out.append(line)
            i += 1
            continue
        if s.startswith("$$"):
            block = [line]
            if s.count("$$") < 2:
                while i + 1 < len(lines):
                    i += 1
                    block.append(lines[i])
                    if "$$" in lines[i]:
                        break
            if i + 1 < len(lines) and lines[i + 1].strip().startswith("{#eq:"):
                i += 1
                block[-1] = block[-1] + " " + lines[i].strip()
            m = EQ_LABEL_RE.search(block[-1])
            if m:
                label = f"eq:{m.group(1)}"
                body = "\n".join(block)
                body = EQ_LABEL_RE.sub("", body).rstrip()
                assert body.endswith("$$")
                body = body[:-2].rstrip() + f" \\qquad ({nums.get(label, '?')}) $$"
                out.append(f"[]{{#{anchor(label)}}}")
                out.extend(body.splitlines())
            else:
                out.extend(block)
            i += 1
            continue
        m = FIG_RE.match(line)
        if m:
            fid = m.group(1)
            a = assets.figures.get(fid)
            if a is None:
                missing.append(f"missing figure asset {fid}")
                out.append(f"**[missing figure: {fid}]**")
            elif "unavailable" in a:
                out.append(f"[]{{#fig-{fid}}}**[asset unavailable: fig:{fid} — see delivery-report.md]**")
            else:
                cap = _rewrite_text(a.get("caption", ""), nums, problems, used)
                out.append(f"![Figure {nums[f'fig:{fid}']}: {cap}]({a['image']}){{#fig-{fid}}}")
            i += 1
            continue
        m = TBL_RE.match(line)
        if m:
            tid = m.group(1)
            a = assets.tables.get(tid)
            if a is None:
                missing.append(f"missing table asset {tid}")
                out.append(f"**[missing table: {tid}]**")
            elif "unavailable" in a:
                out.append(f"[]{{#tbl-{tid}}}**[asset unavailable: tbl:{tid} — see delivery-report.md]**")
            else:
                cap = _rewrite_text(a.get("caption", ""), nums, problems, used)
                md_table = _rewrite_text(a["markdown"], nums, problems, used)
                out += [f"::: {{#tbl-{tid}}}", md_table, "", f": Table {nums[f'tbl:{tid}']}: {cap}", ":::"]
            i += 1
            continue
        c = CAPTION_RE.match(line)
        if c:
            label = f"tbl:{c.group(2)}"
            out.append(f": []{{#{anchor(label)}}}Table {nums[label]}: {_rewrite_text(c.group(1), nums, problems, used)}")
            i += 1
            continue
        out.append(_rewrite_text(line, nums, problems, used))
        i += 1
    defined = {k for k in nums if not (k.startswith("sec:") and k not in _labelled_sections(md))}
    for label in sorted(defined - used):
        problems.append(f"unreferenced: {label}")
    return "\n".join(out) + ("\n" if md.endswith("\n") else ""), problems


def _labelled_sections(md: str) -> set[str]:
    return {f"sec:{m.group(1)}" for m in re.finditer(r"\{#sec:([^}\s]+)\}", md)}
