"""Readiness: independent pass/fail fields computed by plain code. Scores never participate."""

from __future__ import annotations

from .checks import CheckResult
from .items import Items
from .paths import StatePaths
from .provenance import IDENTITY_OK, effective_identity
from .review import Ledger
from .sources import Bundle

ASSET_CHECKS = ("content", "crossrefs", "figures", "tables", "equations", "codebase")


def outcome(d: dict | None, central: bool, state: str) -> str:
    """Per-obligation outcome from spec §11: 'P' passes, 'B' blocks."""
    if state != "ok" or d is None:
        return "B"
    sev = d.get("severity", "none")
    if sev == "critical":
        return "B"
    if d.get("classification") is not None:
        return "P"  # non-support classes pass; a cited/checkable sentence also has its own support obligation
    v = d.get("verdict")
    if v == "supported":
        return "B" if sev == "major" else "P"
    if v == "contradicted":
        return "B"
    if v in ("partly_supported", "insufficient_evidence"):
        return "B" if central or sev == "major" else "P"
    return "B"


def _field(ok: bool | None, reason: str, items=()) -> dict:
    return {"pass": ok, "reason": reason, "items": list(items)}


def _sentence_of(ob: str, items: Items) -> str | None:
    if ob.startswith(("classify:", "support:")):
        return ob.split(":", 1)[1]
    if ob.startswith("cite:"):
        for c in items.citations:
            if c.id == ob:
                return c.sentence_id
    return None


def compute(manuscript_problems: list[str], bundle: Bundle, items: Items, checks: dict[str, CheckResult],
            obligations: list[str] | None, ledger: Ledger | None, central: set[str], package: dict | None,
            home: StatePaths, stale: bool = False) -> dict:
    r: dict = {}
    r["manuscript_complete"] = _field(not manuscript_problems, "validation problems" if manuscript_problems
                                      else "ok", manuscript_problems)
    bad_cites = [k for name in ("citations", "codebase") if name in checks
                 for k in checks[name].failures() if k.startswith("cite:")]
    cited = {c.key for c in items.citations}
    # A stale ledger already blocks review_coverage, so its support rows cannot establish readiness.
    if ledger is not None and not stale:
        cited.update(e["source_key"] for row in ledger.rows() if row.obligation.startswith("support:")
                     for e in row.data.get("evidence") or [])
    known = bundle.keys()
    weak = [k for k in sorted(cited) if k not in known or effective_identity(bundle.entry(k), home) not in IDENTITY_OK]
    r["citation_identity"] = _field(not bad_cites and not weak,
                                    "ok" if not (bad_cites or weak) else
                                    "unresolved citations or unverified source identity", bad_cites + weak)
    if stale:
        r["review_coverage"] = _field(False, "stale")
        r["review_findings"] = _field(False, "stale")
    elif ledger is None or obligations is None:
        r["review_coverage"] = _field(False, "not_reviewed")
        r["review_findings"] = _field(False, "not_reviewed")
    else:
        missing = [o for o in obligations if ledger.state(o) != "ok"]
        r["review_coverage"] = _field(not missing, "ok" if not missing else "obligations not discharged", missing)
        blocked = []
        for o in obligations:
            sid = _sentence_of(o, items)
            is_central = o.startswith("asset:") or (sid in central if sid else False)
            if outcome(ledger.disposition(o), is_central, ledger.state(o)) == "B":
                blocked.append(o)
        r["review_findings"] = _field(not blocked, "ok" if not blocked else "blocking findings", blocked)
    asset_results = [checks[n] for n in ASSET_CHECKS if n in checks]
    asset_fail = [k for result in asset_results for k in result.failures()]
    asset_blockers = {k: v["message"] for result in asset_results for k, v in result.blockers().items()}
    if "content" not in checks:
        asset_blockers["content"] = "Required content check was not run."
    if asset_blockers:
        r["asset_checks"] = _field(False, " ".join(asset_blockers.values()), [*asset_blockers, *asset_fail])
        r["asset_checks"]["status"] = "blocked"
    else:
        r["asset_checks"] = _field(not asset_fail, "asset checks failing" if asset_fail else "ok", asset_fail)
        r["asset_checks"]["status"] = "fail" if asset_fail else "pass"
    if package is None:
        r["package_build"] = _field(None, "not_built")
    else:
        r["package_build"] = _field(bool(package.get("ok")), "ok" if package.get("ok") else "build problems",
                                    package.get("problems", []))
    research = all(r[k]["pass"] is True for k in ("manuscript_complete", "citation_identity", "review_coverage",
                                                    "review_findings", "asset_checks"))
    r["research_ready"] = research
    r["submission_ready"] = research and r["package_build"]["pass"] is True
    r["scores_advisory"] = True
    r["human_review_required"] = True
    return r
