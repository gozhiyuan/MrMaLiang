"""Current assessment of a manuscript version: checks + review ledger + readiness, recomputed from its
actual dependencies. Cached only under an identity that covers every input, so stale JSON never wins."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from tempfile import mkdtemp
from uuid import uuid4

from malaclaw import artifacts

from . import brief, checks as checks_mod, provenance, readiness, review, tools
from .app import Settings, _current
from .export import versions
from .items import inventory
from .sources import load_bundle
from .validate import manuscript_problems

POLICY_VERSION = "5"


def _file_sha(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest() if p.exists() else "-"


def version_dir(s: Settings, run_id: str, version: int | None) -> Path:
    if version is None:
        return _current(s, run_id)[0]
    v = s.home.exports / run_id / f"v{version}"
    if not (v / "export.json").exists():
        raise RuntimeError(f"run {run_id} has no version v{version}")
    return v


def assess(s: Settings, run_id: str, version: int | None = None) -> dict:
    from .research import _context

    v = version_dir(s, run_id, version)
    meta = json.loads((v / "export.json").read_text())
    b = load_bundle(Path(meta["bundle_dir"]))
    out = artifacts.artifact_path(s.home, meta["artifact_sha"])
    # Inputs are verified against their content identities before any cached result is trusted.
    integrity = b.verify()
    if not artifacts.verify(s.home, meta["artifact_sha"]):
        integrity.append(f"manuscript artifact {meta['artifact_sha'][:16]} fails its hash check")
    if b.sha() != meta.get("bundle_sha", b.sha()):
        integrity.append("bundle identity differs from the one recorded at export")
    if integrity:
        return integrity_failure(meta, integrity)
    items = inventory((out / "manuscript.md").read_text(errors="replace"), out)
    base_checks = checks_mod.load_checks(s.home.root / "checks" / meta["artifact_sha"])
    base = review.base_obligations(items, out)
    ctx_now = _context(meta, items, b, out, base, base_checks)
    led_path = v / "review" / "ledger-merged.json"
    ledger = review.ledger_from_json(json.loads(led_path.read_text())) if led_path.exists() else None
    stale = ledger is not None and ledger.context_sha != ctx_now
    if ledger is None and any((p / "review" / "ledger-merged.json").exists() for p in versions(s.home, run_id)
                              if p != v):
        stale = True  # a review exists only for an earlier version
    supported = set()
    if ledger is not None and not stale:
        for ob, rows in ledger.accepted.items():
            if ob.startswith("asset:") and ledger.state(ob) == "ok" and rows[0].data.get("verdict") == "supported":
                supported.add(ob)
    # Tool availability is never part of the cache identity: Pandoc is probed now, and a cached result is
    # reused (or written) only while the probe and every run in this assessment succeed.
    pandoc = tools.probe_pandoc(s.home)
    ident = hashlib.sha256(json.dumps({
        "manuscript": meta["manuscript_sha"], "artifact": meta["artifact_sha"], "bundle": b.sha(),
        "attestations": _file_sha(s.home.root / "attestations.jsonl"),
        "resolutions": _file_sha(s.home.root / "resolutions.json"),
        "ledger": _file_sha(led_path), "context": ctx_now, "policy": POLICY_VERSION,
        "tools": _file_sha(s.home.tools_path), "rubric": brief.rubric_sha(),
        "supported": sorted(supported),
    }, sort_keys=True).encode()).hexdigest()
    cache = v / "assessments" / f"{ident[:24]}.json"
    if pandoc.ok and cache.exists():
        return json.loads(cache.read_text())
    atts = provenance.attestations(s.home)
    checks_root = s.home.root / "checks"
    checks_root.mkdir(parents=True, exist_ok=True)
    # Each run owns its report, even if Pandoc fails after a successful probe.
    cdir = Path(mkdtemp(prefix=f"{meta['artifact_sha']}-{ident[:16]}-", dir=checks_root))
    res = checks_mod.run_checks(out, b, pandoc, dest=cdir, attestations=atts,
                                review_supported=supported)
    completion = {}
    if (out / "completion.json").exists():
        try:
            completion = json.loads((out / "completion.json").read_text())
        except json.JSONDecodeError:
            pass
    obligations = review.derived_obligations(base, ledger) if ledger else None
    central = review.centrality(items, completion, ledger)
    problems = list(dict.fromkeys([*meta.get("problems", []), *manuscript_problems(out, b)]))
    rd = readiness.compute(problems, b, items, res, obligations, ledger, central, None, s.home,
                           stale=stale)
    statuses = {}
    for sub in ("figures", "tables"):
        root = out / "assets" / sub
        for d in sorted(p for p in root.glob("*") if p.is_dir()) if root.exists() else []:
            label = ("fig:" if sub == "figures" else "tbl:") + d.name
            statuses[label] = provenance.data_status(d, b, review_supported=f"asset:{label}" in supported,
                                                     attestations=atts)["status"]
    rd.update({"integrity": [], "assessment_id": ident, "version": meta["version"], "manuscript_sha": meta["manuscript_sha"],
               "checks_dir": str(cdir), "data_status": statuses, "review_supported": sorted(supported),
               "review_context": ctx_now, "review_stale": stale})
    if pandoc.ok and not any(check.blockers() for check in res.values()):
        cache.parent.mkdir(parents=True, exist_ok=True)
        tmp = cache.with_name(f".{cache.stem}-{uuid4().hex}.tmp")
        try:
            tmp.write_text(json.dumps(rd, indent=1))
            tmp.replace(cache)
        finally:
            tmp.unlink(missing_ok=True)
    return rd


def integrity_failure(meta: dict, problems: list[str]) -> dict:
    """A non-cached, all-failing assessment for corrupted or unverifiable stored inputs."""
    field = {"pass": False, "reason": "input_integrity", "items": problems}
    ident = "integrity-" + hashlib.sha256(json.dumps(problems).encode()).hexdigest()
    return {**{k: dict(field) for k in ("manuscript_complete", "citation_identity", "review_coverage",
                                        "review_findings", "asset_checks")},
            "package_build": {"pass": None, "reason": "not_built", "items": []},
            "research_ready": False, "submission_ready": False, "scores_advisory": True,
            "human_review_required": True, "integrity": problems, "assessment_id": ident,
            "version": meta.get("version"), "manuscript_sha": meta.get("manuscript_sha"), "checks_dir": None,
            "data_status": {}, "review_supported": [], "review_context": None, "review_stale": False,
            "next_action": "Stored inputs no longer match their recorded hashes. Restore them from a backup "
                           "or re-run the draft from the original sources; nothing was re-assessed."}
