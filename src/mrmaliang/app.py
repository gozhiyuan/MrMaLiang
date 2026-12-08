"""Application orchestration: draft, editorial review, revise, resume. Each model step is one MalaClaw job."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import uuid
from dataclasses import dataclass, field
from pathlib import Path

from malaclaw import artifacts, jobs
from malaclaw.home import Home
from malaclaw.jobs import JobSpec, Limits, WorkspacePlan
from malaclaw.store import Store

from . import __version__, brief, checks, export, provenance, tools
from .reviews import ReviewStore
from .sources import Bundle, RepoSpec, load_bundle, prepare_bundle
from .validate import manuscript_problems

APP = "mrmaliang"


@dataclass
class Settings:
    home: Home
    adapter: str = "claude_code"
    adapter_options: dict = field(default_factory=dict)
    model: str | None = None
    wall_seconds: int = 2400
    snapshot_interval: float = 30.0

    def limits(self, wall: int | None = None) -> Limits:
        return Limits(wall_seconds=wall or self.wall_seconds, snapshot_interval=self.snapshot_interval)


def _store(s: Settings) -> Store:
    return Store(s.home)


def _sha_text(t: str) -> str:
    return hashlib.sha256(t.encode()).hexdigest()


def store_bundle(s: Settings, paths, repo, bib, results) -> Bundle:
    tmp = s.home.tmp / f"bundle-{uuid.uuid4().hex}"
    b = prepare_bundle(list(paths), tmp, repo=repo, bib=bib, results=list(results))
    final = s.home.root / "bundles" / b.sha()
    final.parent.mkdir(parents=True, exist_ok=True)
    if final.exists():
        shutil.rmtree(tmp)
    else:
        os.rename(tmp, final)
        jobs._make_readonly(final)
    return load_bundle(final)


def _spec(s: Settings, job_type: str, inputs: dict, workspace: WorkspacePlan, outputs: list[str],
          validator: str, budget_id: str | None = None, wall: int | None = None) -> JobSpec:
    return JobSpec(app=APP, job_type=job_type, version=__version__, inputs=inputs, adapter=s.adapter,
                   adapter_options=dict(s.adapter_options), model=s.model, prompt=brief.PROMPT,
                   workspace=workspace, outputs=outputs, validator=validator, limits=s.limits(wall),
                   budget_id=budget_id)


STAGES = {"draft": [], "research": ["research-review"], "submission": ["research-review", "package"]}


def pending_stages(s: Settings, run_id: str) -> list[str]:
    intent = ReviewStore(s.home).intent(run_id)
    return [st for st in STAGES.get(intent.get("mode", "draft"), []) if st not in intent.get("done", [])]


def continue_stages(s: Settings, run_id: str) -> dict:
    """Run the stages selected at creation (research review, package) that have not run yet.
    Explicit by design: resuming a draft never spends on later stages by itself."""
    rs = ReviewStore(s.home)
    intent = rs.intent(run_id)
    out: dict = {"ran": []}
    if export.current_version(s.home, run_id) is None:
        out["error"] = "no exported manuscript yet; resume the draft first"
        return out
    run = _store(s).get_run(run_id)
    if run["exec_status"] != "completed":
        out["error"] = f"the draft is {run['exec_status']}; resume it before running later stages"
        return out
    for stage in pending_stages(s, run_id):
        if stage == "research-review":
            from .research import research_review

            r = research_review(s, run_id, budget=intent.get("review_budget"))
            out["research"] = r
            if r["status"] == "failed":
                break
        elif stage == "package":
            from .package import build

            out["package"] = build(s, run_id)
        intent.setdefault("done", []).append(stage)
        rs.set_intent(run_id, intent)
        out["ran"].append(stage)
    return out


def _result(s: Settings, run_id: str, v: Path | None) -> dict:
    run = _store(s).get_run(run_id)
    st = jobs.status(_store(s), s.home, run_id)
    manuscript = None
    if v is not None:
        manuscript = json.loads((v / "export.json").read_text())["status"]
    probs = (st["diagnostics"] or {}).get("problems", [])
    nxt = (run["next_action"] or "").replace("malaclaw resume", "maliang resume")
    if run["exec_status"] in ("queued", "blocked", "interrupted") and "maliang resume" not in nxt:
        nxt = (nxt + " " if nxt else "") + f"Then run `maliang resume {run_id}`."
    pending = pending_stages(s, run_id)
    if v is not None and run["exec_status"] == "completed" and pending:
        nxt = (nxt + " " if nxt else "") + f"Selected stages pending: run `maliang continue {run_id}`."
    return {"run_id": run_id, "status": run["exec_status"], "reason": run["reason"],
            "next_action": nxt or None, "export": v, "manuscript": manuscript, "problems": probs,
            "usage": st["usage"], "pending_stages": pending}


def draft(s: Settings, question: str, sources: list[Path], repo: RepoSpec | None = None,
          audience: str = "researchers", mtype: str = "review", length: int = 4000, bib: Path | None = None,
          results=(), mode: str = "draft", review_budget: dict | None = None, budget_id: str | None = None,
          wait: bool = True) -> dict:
    b = store_bundle(s, sources, repo, bib, results)
    text = brief.draft_brief(question, audience, mtype, length, b)
    ws = WorkspacePlan(readonly={"sources": str(b.dir)},
                       files={"brief.md": text, "skill.md": brief.skill_text("draft")})
    spec = _spec(s, "draft", {"bundle": b.sha(), "brief": _sha_text(text)}, ws,
                 ["manuscript.md", "completion.json"], "mrmaliang.validate:draft_validator", budget_id)
    adm = jobs.submit(spec, home=s.home, wait=wait)
    ReviewStore(s.home).link(adm.run_id, "draft", str(b.dir), question=question,
                             intent={"mode": mode, "review_budget": review_budget, "done": []})
    if not wait:
        return _result(s, adm.run_id, None)
    v = finalize(s, adm.run_id)
    if v is not None and _store(s).get_run(adm.run_id)["exec_status"] == "completed" and mode != "draft":
        stages = continue_stages(s, adm.run_id)
        res = _result(s, adm.run_id, export.current_version(s.home, adm.run_id))
        res.update({k: stages[k] for k in ("research", "package") if k in stages})
        return res
    return _result(s, adm.run_id, v)


def finalize(s: Settings, run_id: str, export_run: str | None = None, label: str | None = None) -> Path | None:
    """Export the run's saved manuscript. Deterministic and idempotent per artifact; never calls a model.

    A completed run exports its accepted output. A draft that was interrupted, blocked, cancelled, or whose
    output contract failed exports its newest saved manuscript as an explicit partial draft; the job status
    is unchanged. A revision updates the parent's versions only when it completed.
    """
    store = _store(s)
    run = store.get_run(run_id)
    info = ReviewStore(s.home).run_info(run_id)
    if info is None:
        return None
    kind = info["kind"]
    export_run = export_run or (info["parent_run"] if info["parent_run"] else run_id)
    prefix: list[str] = []
    if run["exec_status"] == "completed":
        sha, label = artifacts.latest(store, run_id, ("complete",)), label or (
            "revision" if kind == "revise" else "draft")
    elif kind == "revise":
        return None
    elif run["exec_status"] in ("interrupted", "blocked", "cancelled"):
        sha, label = artifacts.latest(store, run_id, ("partial",)), "partial-draft"
        prefix = [f"run {run['exec_status']} ({run['reason']}): this is saved partial work"]
    elif run["exec_status"] == "failed" and run["reason"] == "invalid_output":
        sha, label = artifacts.latest(store, run_id, ("rejected",)), "partial-draft"
        diag = (jobs.status(store, s.home, run_id)["diagnostics"] or {}).get("problems", [])
        prefix = ["output contract not met (job failed): " + "; ".join(diag)]
    else:
        return None
    if sha is None or not artifacts.verify(s.home, sha):
        return None
    # Same bytes can be first saved as partial work and later accepted as complete: match the label too.
    existing = export.find_export(s.home, export_run, artifact_sha=sha, label=label)
    if existing:
        return existing
    out = artifacts.artifact_path(s.home, sha)
    if not (out / "manuscript.md").exists():
        return None
    b = load_bundle(Path(info["bundle_dir"]))
    meta = {"artifact_sha": sha, "job_run": run_id}
    usage = jobs.status(store, s.home, run_id)["usage"]
    try:
        problems = prefix + manuscript_problems(out, b)
        cdir = s.home.root / "checks" / sha
        res = checks.run_checks(out, b, tools.probe_pandoc(s.home), dest=cdir,
                                attestations=provenance.attestations(s.home))
        v = export.export_version(s.home, export_run, out, b, usage, res, cdir, problems, label=label, meta=meta)
    except Exception as e:  # deliver the saved manuscript anyway, with the error visible
        v = export.export_minimal(s.home, export_run, out, b, usage, prefix + [f"internal error during checks/export: "
                                                                             f"{e!r}"], label=label, meta=meta)
    ReviewStore(s.home).mark_stale(export_run, json.loads((v / "export.json").read_text())["manuscript_sha"])
    return v


def _current(s: Settings, run_id: str) -> tuple[Path, dict, Bundle]:
    v = export.current_version(s.home, run_id)
    if v is None:
        raise RuntimeError(f"run {run_id} has no exported manuscript yet")
    meta = json.loads((v / "export.json").read_text())
    return v, meta, load_bundle(Path(meta["bundle_dir"]))


def _stage_manuscript(s: Settings, v: Path) -> Path:
    """A clean copy of the author's manuscript (pre-export source) plus assets, for a job to read or seed."""
    d = s.home.tmp / f"stage-{uuid.uuid4().hex}"
    d.mkdir(parents=True)
    shutil.copy2(v / "manuscript.source.md", d / "manuscript.md")
    for extra in ("completion.json",):
        if (v / extra).exists():
            shutil.copy2(v / extra, d / extra)
    src_assets = v / "assets-source" if (v / "assets-source").exists() else v / "assets"
    if src_assets.exists():
        shutil.copytree(src_assets, d / "assets")
    return d


def review(s: Settings, run_id: str, wait: bool = True) -> dict:
    v, meta, b = _current(s, run_id)
    rs = ReviewStore(s.home)
    rid = rs.add_review(run_id, "editorial", meta["manuscript_sha"], meta["version"])
    staged = _stage_manuscript(s, v)
    ws = WorkspacePlan(readonly={"sources": str(b.dir), "manuscript": str(staged)},
                       files={"brief.md": brief.review_brief(), "skill.md": brief.skill_text("review")})
    spec = _spec(s, "review", {"manuscript": meta["manuscript_sha"], "bundle": b.sha()}, ws, ["review.md"],
                 "mrmaliang.validate:review_validator")
    spec.reuse = False
    adm = jobs.submit(spec, home=s.home, wait=wait)
    rs.update_review(rid, job_run=adm.run_id)
    run = _store(s).get_run(adm.run_id)
    if run["exec_status"] != "completed":
        rs.update_review(rid, status="failed")
        return {"review_id": rid, "status": "failed", "reason": run["reason"], "path": None}
    sha = artifacts.latest(_store(s), adm.run_id, ("complete",))
    dest = s.home.exports / run_id / "reviews" / rid
    dest.mkdir(parents=True)
    shutil.copy2(artifacts.artifact_path(s.home, sha) / "review.md", dest / "review.md")
    rs.update_review(rid, status="available", review_sha=sha)
    return {"review_id": rid, "status": "available", "reason": None, "path": dest / "review.md"}


def reviews_for(s: Settings, run_id: str, kind: str | None = None) -> list[dict]:
    return ReviewStore(s.home).reviews(run_id, kind)


def revise(s: Settings, run_id: str, request: str, use_review: bool = False, wait: bool = True) -> dict:
    v, meta, b = _current(s, run_id)
    staged = _stage_manuscript(s, v)
    seed = {"manuscript.md": str(staged / "manuscript.md")}
    if (staged / "completion.json").exists():
        seed["completion.json"] = str(staged / "completion.json")
    if (staged / "assets").exists():
        seed["assets"] = str(staged / "assets")
    readonly = {"sources": str(b.dir)}
    has_review = False
    if use_review:
        avail = [r for r in reviews_for(s, run_id, "editorial") if r["status"] == "available"
                 and r["manuscript_sha"] == meta["manuscript_sha"]]
        if avail:
            readonly["review"] = str(s.home.exports / run_id / "reviews" / avail[0]["id"])
            has_review = True
    ws = WorkspacePlan(readonly=readonly, seed_out=seed,
                       files={"brief.md": brief.revise_brief(request, has_review),
                              "skill.md": brief.skill_text("revise")})
    spec = _spec(s, "revise", {"manuscript": meta["manuscript_sha"], "request": _sha_text(request),
                               "review": readonly.get("review", "")}, ws,
                 ["manuscript.md", "completion.json", "changes.md"], "mrmaliang.validate:revise_validator")
    adm = jobs.submit(spec, home=s.home, wait=wait)
    ReviewStore(s.home).link(adm.run_id, "revise", str(b.dir), parent=run_id, question=request)
    if not wait:
        return _result(s, adm.run_id, None)
    out = _result(s, adm.run_id, finalize(s, adm.run_id) if _store(s).get_run(adm.run_id)["exec_status"]
                  == "completed" else None)
    rejected = artifacts.latest(_store(s), adm.run_id, ("rejected",))
    out["rejected_candidate"] = artifacts.artifact_path(s.home, rejected) if rejected and out["export"] is None else None
    cur = export.current_version(s.home, run_id)
    out["current_version"] = cur.name if cur else None
    return out


def resume(s: Settings, run_id: str, wait: bool = True) -> dict:
    info = ReviewStore(s.home).run_info(run_id)
    kind = info["kind"] if info else "draft"
    jobs.resume(_store(s), s.home, run_id, continuation_note=brief.continuation_note(kind), wait=wait)
    if not wait:
        return _result(s, run_id, None)
    return _result(s, run_id, finalize(s, run_id))
