"""Brief rendering and packaged skills."""

from __future__ import annotations

import hashlib
import json
from importlib import resources

from .sources import Bundle

PROMPT = ("Read brief.md and skill.md in the current directory and follow them exactly. "
          "Write only under out/.")


def skill_text(name: str) -> str:
    return resources.files("mrmaliang").joinpath("skills", f"{name}.md").read_text()


def skill_sha(name: str) -> str:
    return hashlib.sha256(skill_text(name).encode()).hexdigest()


def rubric() -> dict:
    return json.loads(resources.files("mrmaliang").joinpath("skills", "rubric.json").read_text())


def rubric_sha() -> str:
    return hashlib.sha256(json.dumps(rubric(), sort_keys=True).encode()).hexdigest()


def _catalogue(bundle: Bundle) -> str:
    rows = ["| key | kind | title | size | status |", "|---|---|---|---|---|"]
    for e in bundle.entries:
        size = f"{e.pages} pages" if e.pages else (f"{e.lines} lines" if e.lines else "-")
        status = e.extraction if e.extraction != "failed" else "unavailable (do not cite)"
        rows.append(f"| {e.key} | {e.kind} | {e.title} | {size} | {status} |")
    return "\n".join(rows)


def draft_brief(question: str, audience: str, mtype: str, length: int, bundle: Bundle) -> str:
    repo = any(e.kind == "repo" for e in bundle.entries)
    return f"""# Brief

**Question:** {question}

**Audience:** {audience}
**Manuscript type:** {mtype}
**Approximate length:** {length} words

## Sources

Extracted text is in `sources/text/<key>.txt` (PDF pages marked `<<page N>>`); original files in
`sources/files/`.{" The pinned repository snapshot is in `sources/repo/`; never run it." if repo else ""}

{_catalogue(bundle)}

## Output contract

- `out/manuscript.md` — the manuscript (required).
- `out/completion.json` — title, sections, gaps, central_claims (required).
- `out/assets/...` — optional figure/table data and specs, symbols.json.

Follow `skill.md`. Deliver a complete draft; state gaps instead of inventing evidence.
"""


def review_brief() -> str:
    return ("# Brief\n\nReview the manuscript in `manuscript/manuscript.md` against `sources/`. "
            "Write `out/review.md` following `skill.md`.\n")


def revise_brief(request: str, has_review: bool) -> str:
    extra = "\nAn advisory review is in `review/review.md`; use it where the evidence supports it.\n" if has_review else ""
    return f"# Brief\n\n## Revision request\n\n{request}\n{extra}\nFollow `skill.md`. Write `out/changes.md`.\n"


def research_review_brief(context_sha: str, remaining: list[str] | None = None) -> str:
    scope = ("This is a **continuation**. Assess only these obligations (all others are already done):\n\n"
             + "\n".join(f"- {o}" for o in remaining) + "\n") if remaining else \
        "Assess every obligation in `review-input/obligations.json`.\n"
    return f"""# Brief

Review context: `{context_sha}` (do not change).

{scope}
Follow `skill.md`. Append each ledger row to `out/review/ledger.jsonl` as soon as you assess it.
"""


def continuation_note(kind: str) -> str:
    return (f"# Continue\n\nA previous {kind} session was interrupted. The files it saved are already in "
            "`out/`. Read them, keep what is good, and finish the task described in brief.md. "
            "Do not start over unless the saved files are unusable.\n")
