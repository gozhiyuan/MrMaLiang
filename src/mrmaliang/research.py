"""Research review: one native session per invocation, writing a ledger the host validates.

Obligations and coverage are computed by the host. A continuation is a new, explicitly requested
invocation limited to the remaining obligations of the same review context.
"""

from __future__ import annotations

import hashlib
import json
import shutil
import uuid
from pathlib import Path
from tempfile import TemporaryDirectory

from malaclaw import artifacts, jobs
from malaclaw.jobs import WorkspacePlan
from malaclaw.store import Store

from . import brief, checks, provenance, review, tools
from .app import Settings, _current, _spec, _stage_manuscript
from .items import inventory
from .reviews import ReviewStore
from .sources import Bundle


def _put(src: Path, dst: Path) -> None:
    """Copy contents only (artifacts are read-only) and replace any earlier copy."""
    dst.unlink(missing_ok=True)
    shutil.copyfile(src, dst)


def _dir_sha(p: Path) -> str:
    h = hashlib.sha256()
    if p.exists():
        for f in sorted(x for x in p.rglob("*") if x.is_file()):
            h.update(str(f.relative_to(p)).encode())
            h.update(f.read_bytes())
    return h.hexdigest()


def _context(meta: dict, items, b: Bundle, out: Path, obligations: list[str], check_digests: dict[str, str]) -> str:
    return review.context_sha(manuscript=meta["manuscript_sha"], items=items.sha(), bundle=b.sha(),
                              assets=_dir_sha(out / "assets"), rubric=brief.rubric_sha(),
                              obligations=hashlib.sha256(json.dumps(obligations).encode()).hexdigest(),
                              skill=brief.skill_sha("research-review"),
                              check_digest_version=checks.INPUT_DIGEST_VERSION, checks=check_digests)


def _state_dir(s: Settings, run_id: str, version: Path) -> Path:
    return version / "review"


def _load_state(d: Path) -> review.Ledger | None:
    p = d / "ledger-merged.json"
    return review.ledger_from_json(json.loads(p.read_text())) if p.exists() else None


def _stage_inputs(s: Settings, items, obligations, out: Path, checks_dir: Path) -> Path:
    d = s.home.tmp / f"review-input-{uuid.uuid4().hex}"
    d.mkdir(parents=True)
    (d / "items.json").write_text(json.dumps(items.to_json(), indent=1))
    (d / "obligations.json").write_text(json.dumps(obligations, indent=1))
    (d / "rubric.json").write_text(json.dumps(brief.rubric(), indent=1))
    (d / "checks").mkdir()
    for f in checks_dir.glob("*.json"):
        shutil.copy2(f, d / "checks" / f.name)
    (d / "figures").mkdir()
    for png in (checks_dir / "render").glob("fig-*/figure.png"):
        shutil.copy2(png, d / "figures" / f"{png.parent.name[4:]}.png")
    if (out / "completion.json").exists():
        shutil.copy2(out / "completion.json", d / "completion.json")
    return d


def research_review(s: Settings, run_id: str, budget: dict | None = None, cont: bool = False,
                    wait: bool = True) -> dict:
    store = Store(s.home)
    v, meta, b = _current(s, run_id)
    out = artifacts.artifact_path(s.home, meta["artifact_sha"])
    items = inventory((out / "manuscript.md").read_text(errors="replace"), out)
    base = review.base_obligations(items, out)
    check_digests = checks.input_digests(out, b)
    ctx = _context(meta, items, b, out, base, check_digests)
    sdir = _state_dir(s, run_id, v)
    prior = _load_state(sdir) if cont else None
    if cont and (prior is None or prior.context_sha != ctx):
        raise RuntimeError("nothing to continue: no partial research review for the current manuscript")
    remaining = None
    # The allowed set includes support obligations derived from classifications validated earlier, so a
    # continuation can discharge them without repeating the classification.
    allowed = review.derived_obligations(base, prior) if prior is not None else base
    if prior is not None:
        remaining = review.coverage(allowed, prior)["remaining"]
        if not remaining:
            return _finish(s, run_id, v, meta, b, items, base, prior, sdir, None, ctx)
    rs = ReviewStore(s.home)
    rid = rs.add_review(run_id, "research", meta["manuscript_sha"], meta["version"], context_sha=ctx)
    staged = _stage_manuscript(s, v)
    checks_dir = s.home.root / "checks" / meta["artifact_sha"]
    historical = checks.load_checks(checks_dir)
    if {name: result.inputs_sha for name, result in historical.items()} == check_digests:
        inputs_dir = _stage_inputs(s, items, allowed, out, checks_dir)
    else:
        with TemporaryDirectory(prefix="review-checks-", dir=s.home.tmp) as scratch:
            checks.run_checks(out, b, tools.probe_pandoc(s.home), dest=Path(scratch),
                              attestations=provenance.attestations(s.home))
            inputs_dir = _stage_inputs(s, items, allowed, out, Path(scratch))
    ws = WorkspacePlan(readonly={"sources": str(b.dir), "manuscript": str(staged), "review-input": str(inputs_dir)},
                       files={"brief.md": brief.research_review_brief(ctx, remaining),
                              "skill.md": brief.skill_text("research-review")})
    budget_id, wall = None, None
    if budget:
        budget_id = store.create_budget(budget.get("tokens"), None, budget.get("wall_seconds"))
        wall = budget.get("wall_seconds")
    spec = _spec(s, "research-review", {"context": ctx, "remaining": json.dumps(remaining)}, ws, [],
                 "mrmaliang.validate:research_review_validator", budget_id, wall)
    spec.reuse = not cont
    adm = jobs.submit(spec, home=s.home, wait=wait)
    rs.update_review(rid, job_run=adm.run_id)
    if not wait:
        return {"review_id": rid, "status": "pending", "job_run": adm.run_id}
    sha = artifacts.latest(store, adm.run_id, ("complete", "partial", "rejected"))
    run = store.get_run(adm.run_id)
    ledger = None
    attempt_id = None
    if sha is not None:
        with store.read() as c:
            row = c.execute("SELECT attempt_id FROM artifacts WHERE sha256=? AND run_id=?", (sha, adm.run_id)).fetchone()
        attempt_id = row["attempt_id"] if row else adm.attempt_id
        art = artifacts.artifact_path(s.home, sha)
        ledger = review.parse_ledger(art / "review" / "ledger.jsonl", attempt_id or "att", ctx, set(allowed),
                                     items, b)
        if prior is not None:
            ledger = review.merge(prior, ledger)
        sdir.mkdir(parents=True, exist_ok=True)
        for name in ("scorecard.json", "report.md"):
            if (art / "review" / name).exists():
                _put(art / "review" / name, sdir / name)
        if (art / "review" / "ledger.jsonl").exists():
            _put(art / "review" / "ledger.jsonl", sdir / f"ledger-{attempt_id}.jsonl")
    elif prior is not None:
        ledger = prior
    result = _finish(s, run_id, v, meta, b, items, base, ledger, sdir, run, ctx)
    status = result["status"]
    rs.update_review(rid, status={"available": "available", "partial": "partial"}.get(status, "failed"),
                     review_sha=sha)
    result.update({"review_id": rid, "job_run": adm.run_id, "attempt_id": attempt_id or adm.attempt_id})
    return result


def _finish(s, run_id, v, meta, b, items, base, ledger, sdir: Path, run, ctx) -> dict:
    completion = {}
    out = artifacts.artifact_path(s.home, meta["artifact_sha"])
    if (out / "completion.json").exists():
        completion = json.loads((out / "completion.json").read_text())
    obligations = review.derived_obligations(base, ledger) if ledger else base
    cov = review.coverage(obligations, ledger) if ledger else {"partial": True, "remaining": obligations,
                                                               "categories": {}}
    sdir.mkdir(parents=True, exist_ok=True)
    if ledger is not None:
        (sdir / "ledger-merged.json").write_text(json.dumps(review.ledger_to_json(ledger), indent=1))
        if (sdir / "scorecard.json").exists():
            card = json.loads((sdir / "scorecard.json").read_text())
            (sdir / "scorecard-problems.json").write_text(
                json.dumps(review.scorecard_problems(card, ledger, brief.rubric()), indent=1))
    (sdir / "coverage.json").write_text(json.dumps(cov, indent=1))
    (sdir / "context.json").write_text(json.dumps({"context_sha": ctx, "manuscript_sha": meta["manuscript_sha"]}))
    from .assessment import assess

    rd = assess(s, run_id, meta["version"])
    (sdir / "readiness.json").write_text(json.dumps(rd, indent=1))  # record of the assessment at review time
    if ledger is None or (run is not None and run["exec_status"] not in ("completed",) and not ledger.accepted):
        status = "failed"
    else:
        status = "partial" if cov["partial"] else "available"
    return {"status": status, "coverage": cov, "readiness": rd, "review_dir": sdir,
            "reason": run["reason"] if run else None}


def current_readiness(s: Settings, run_id: str, version: int | None = None) -> dict:
    """Readiness for a version (default: current), recomputed from its current dependencies."""
    from .assessment import assess

    return assess(s, run_id, version)
