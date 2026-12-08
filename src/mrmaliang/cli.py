"""`maliang` command line."""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path

from malaclaw import jobs
from malaclaw.home import get_home
from malaclaw.store import Store

from . import app, calibrate, export, provenance, review, tools
from .sources import PreparationError, RepoSpec, load_bundle


def settings_from_env(model: str | None = None) -> app.Settings:
    home = get_home().ensure()
    return app.Settings(home=home, adapter=os.environ.get("MALIANG_ADAPTER", "claude_code"),
                        adapter_options={"executable": os.environ.get("MALIANG_CLAUDE", "claude")},
                        model=model or os.environ.get("MALIANG_MODEL"),
                        wall_seconds=int(os.environ.get("MALIANG_WALL_SECONDS", "2400")))


def _repo(arg: str | None) -> RepoSpec | None:
    if not arg:
        return None
    path, _, rest = arg.partition("@")
    commit, _, paths = rest.partition(":")
    if not commit:
        raise SystemExit("--repo must be PATH@COMMIT[:path1,path2]")
    return RepoSpec(path, commit, paths.split(",") if paths else ["."])


def _print_result(r: dict) -> int:
    print(f"{r['run_id']} {r['status']}" + (f" ({r['reason']})" if r.get("reason") else ""))
    if r.get("export"):
        print(f"  manuscript ({r['manuscript']}): {Path(r['export']) / 'manuscript.md'}")
        print(f"  sources: {Path(r['export']) / 'sources.md'}")
        print(f"  report: {Path(r['export']) / 'delivery-report.md'}")
    if "pending_stages" in r and (r["pending_stages"] or r.get("research") or r.get("package")):
        print(f"  pending stages: {', '.join(r['pending_stages']) or 'none'}")
    if r.get("next_action"):
        print(f"  next: {r['next_action']}")
    for p in r.get("problems") or []:
        print(f"  problem: {p}")
    if r.get("research"):
        rr = r["research"]
        print(f"  research review: {rr['status']}; research_ready={rr['readiness']['research_ready']}")
    if r.get("package"):
        print(f"  package: {r['package']['dir']} ok={r['package']['ok']}")
    if r.get("export") or r["status"] == "running":
        return 0
    return 3 if r["status"] in ("blocked", "queued") else 4


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="maliang")
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("draft")
    p.add_argument("question")
    p.add_argument("--sources", nargs="*", default=[])
    p.add_argument("--repo")
    p.add_argument("--audience", default="researchers")
    p.add_argument("--type", dest="mtype", default="review", choices=["review", "codebase-paper"])
    p.add_argument("--length", type=int, default=4000)
    p.add_argument("--bib")
    p.add_argument("--results", nargs=2, action="append", metavar=("CSV", "META"), default=[])
    p.add_argument("--mode", default="draft", choices=["draft", "research", "submission"])
    p.add_argument("--review-tokens", type=int)
    p.add_argument("--review-wall", type=int)
    p.add_argument("--model")
    p.add_argument("--no-wait", action="store_true")
    for name in ("review", "resume", "export", "continue"):
        q = sub.add_parser(name)
        q.add_argument("run")
    q = sub.add_parser("research-review")
    q.add_argument("run"); q.add_argument("--continue", dest="cont", action="store_true")
    q.add_argument("--tokens", type=int); q.add_argument("--wall", type=int)
    q = sub.add_parser("revise")
    q.add_argument("run"); q.add_argument("--request", required=True); q.add_argument("--use-review", action="store_true")
    q = sub.add_parser("package"); q.add_argument("run"); q.add_argument("--version", type=int)
    q.add_argument("--rebuild", action="store_true", help="rebuild even if a valid package exists")
    q = sub.add_parser("attest")
    q.add_argument("kind", choices=["source", "data"]); q.add_argument("target"); q.add_argument("--by", required=True)
    q.add_argument("--sha", help="sha being attested (default: the source sha for sources)")
    q.add_argument("--run", required=False, help="run whose manuscript/bundle holds the target (required)")
    q = sub.add_parser("calibrate"); q.add_argument("human"); q.add_argument("--against", required=True)
    q = sub.add_parser("doctor"); q.add_argument("--pandoc")
    q = sub.add_parser("status"); q.add_argument("run", nargs="?")
    q = sub.add_parser("resolve-identifiers"); q.add_argument("run")
    args = ap.parse_args(argv)
    s = settings_from_env(getattr(args, "model", None))
    store = Store(s.home)
    jobs.reconcile(store, s.home)

    if args.cmd == "draft":
        budget = None
        if args.review_tokens or args.review_wall:
            budget = {"tokens": args.review_tokens, "wall_seconds": args.review_wall}
        try:
            r = app.draft(s, args.question, [Path(x) for x in args.sources], repo=_repo(args.repo),
                          audience=args.audience, mtype=args.mtype, length=args.length,
                          bib=Path(args.bib) if args.bib else None,
                          results=[(Path(a), Path(b)) for a, b in args.results], mode=args.mode,
                          review_budget=budget, wait=not args.no_wait)
        except PreparationError as e:
            print(str(e), file=sys.stderr)
            return 3
        return _print_result(r)
    if args.cmd == "resume":
        return _print_result(app.resume(s, args.run))
    if args.cmd == "continue":
        out = app.continue_stages(s, args.run)
        if out.get("error"):
            print(f"refused: {out['error']}", file=sys.stderr)
            return 3
        rr = out.get("research")
        if rr:
            print(f"research review {rr['status']}; research_ready={rr['readiness']['research_ready']}")
        if out.get("package"):
            print(f"package {out['package']['dir']} ok={out['package']['ok']}")
        print(f"pending stages: {', '.join(app.pending_stages(s, args.run)) or 'none'}")
        return 0 if not app.pending_stages(s, args.run) else 3
    if args.cmd == "export":
        v = app.finalize(s, args.run)
        print(v or "nothing to export")
        return 0 if v else 4
    if args.cmd == "review":
        r = app.review(s, args.run)
        print(f"{r['review_id']} {r['status']}" + (f" {r['path']}" if r["path"] else f" ({r['reason']})"))
        return 0 if r["status"] == "available" else 4
    if args.cmd == "research-review":
        from .research import research_review

        budget = {"tokens": args.tokens, "wall_seconds": args.wall} if (args.tokens or args.wall) else None
        try:
            r = research_review(s, args.run, budget=budget, cont=args.cont)
        except RuntimeError as e:
            print(f"refused: {e}", file=sys.stderr)
            return 3
        cov = r["coverage"]
        print(f"research review {r['status']}; remaining obligations: {len(cov.get('remaining', []))}")
        print(f"  research_ready={r['readiness']['research_ready']}  dir: {r['review_dir']}")
        for k in ("manuscript_complete", "citation_identity", "review_coverage", "review_findings", "asset_checks"):
            f = r["readiness"][k]
            status = f.get("status", "pass" if f["pass"] else "fail")
            print(f"  {k}: {status if status == 'pass' else status.upper()} ({f['reason']})")
        return {"available": 0, "partial": 3}.get(r["status"], 4)
    if args.cmd == "revise":
        r = app.revise(s, args.run, args.request, use_review=args.use_review)
        code = _print_result(r)
        if r.get("rejected_candidate"):
            print(f"  rejected candidate: {r['rejected_candidate']}")
            print(f"  current version unchanged: {r['current_version']}")
        return code
    if args.cmd == "package":
        from .package import build

        r = build(s, args.run, args.version, force=args.rebuild)
        print(f"package {r['dir'] or '(not built)'} ok={r['ok']} submission_ready={r['readiness']['submission_ready']}"
              + (" (reused)" if r.get("reused") else ""))
        for fmt, st in r["formats"].items():
            print(f"  {fmt}: {st}")
        for p in r["problems"]:
            print(f"  problem: {p}")
        return 0 if r["ok"] else 4
    if args.cmd == "attest":
        if not args.run:
            print("attest needs --run RUN to identify the source or asset being attested", file=sys.stderr)
            return 2
        v = export.current_version(s.home, args.run)
        if v is None:
            print(f"run {args.run} has no exported manuscript", file=sys.stderr)
            return 2
        meta = json.loads((v / "export.json").read_text())
        if args.kind == "source":
            bundle = load_bundle(Path(meta["bundle_dir"]))
            if args.target not in bundle.keys():
                print(f"unknown source key {args.target!r}; known: {', '.join(sorted(bundle.keys()))}", file=sys.stderr)
                return 2
            sha = bundle.entry(args.target).sha256
        else:
            m = re.fullmatch(r"(fig|tbl):([\w-]+)", args.target)
            from malaclaw import artifacts

            out = artifacts.artifact_path(s.home, meta["artifact_sha"])
            d = out / "assets" / ("figures" if m and m.group(1) == "fig" else "tables") / (m.group(2) if m else "")
            if not m or not d.is_dir():
                print(f"unknown asset {args.target!r} in the current version", file=sys.stderr)
                return 2
            sha = provenance.data_status(d, load_bundle(Path(meta["bundle_dir"])))["inputs_sha"]
        if args.sha and args.sha != sha:
            print(f"--sha does not match the current content ({sha[:12]}); refusing", file=sys.stderr)
            return 2
        provenance.attest(s.home, args.kind, args.target, args.by, sha)
        print(f"attested {args.kind} {args.target} ({sha[:12]}) by {args.by}")
        return 0
    if args.cmd == "calibrate":
        v = export.current_version(s.home, args.against)
        led = review.ledger_from_json(json.loads((v / "review" / "ledger-merged.json").read_text()))
        human = [json.loads(l) for l in Path(args.human).read_text().splitlines() if l.strip()]
        print(json.dumps(calibrate.report(human, led), indent=1))
        return 0
    if args.cmd == "doctor":
        try:
            rec = tools.doctor(s.home, args.pandoc)
        except tools.ToolError as e:
            print(str(e), file=sys.stderr)
            return 3
        print(f"pandoc {rec['pandoc']['version']} at {rec['pandoc']['path']}")
        eng = rec.get("pdf_engine")
        print(f"pdf engine: {eng['name']} {eng['path']}" if eng else "pdf engine: none (PDF export unavailable)")
        return 0
    if args.cmd == "resolve-identifiers":
        meta = json.loads((export.current_version(s.home, args.run) / "export.json").read_text())
        print(json.dumps(provenance.resolve_identifiers(load_bundle(Path(meta["bundle_dir"])), s.home), indent=1))
        return 0
    if args.cmd == "status":
        if not args.run:
            runs = [r for r in store.list_runs(200) if r["app"] == "mrmaliang"]
            if not runs:
                print("no runs")
            for r in runs:
                v = export.current_version(s.home, r["id"])
                print(f"{r['id']}  {r['job_type']}  {r['exec_status']}  {v.name if v else '-'}")
            return 0
        st = jobs.status(store, s.home, args.run)
        run = st["run"]
        print(f"{run['id']}  {run['job_type']}  {run['exec_status']}" + (f" ({run['reason']})" if run["reason"] else ""))
        if run["next_action"]:
            print(f"  next: {run['next_action']}")
        print("  usage: " + ", ".join(f"{k}={u['value']}{'' if u['known'] else ' (unknown)'}"
                                       for k, u in st["usage"].items()))
        from .assessment import assess

        for v in export.versions(s.home, args.run):
            meta = json.loads((v / "export.json").read_text())
            try:
                cur = assess(s, args.run, meta["version"]) if meta.get("artifact_sha") else None
            except Exception as e:  # status must still print
                cur = {"research_ready": f"unavailable ({e!r})"}
            ready = cur["research_ready"] if cur else "n/a"
            print(f"  {v.name}: {meta['label']} {meta['status']}  research_ready={ready}  {v}")
        for rv in app.reviews_for(s, args.run):
            print(f"  review {rv['id']} {rv['kind']} {rv['status']} (v{rv['version']})")
        print(f"  pending stages: {', '.join(app.pending_stages(s, args.run)) or 'none'}")
        cur = export.current_version(s.home, args.run)
        if cur is not None and (cur / "package" / "result.json").exists():
            pk = json.loads((cur / "package" / "result.json").read_text())
            print(f"  package ({cur.name}): ok={pk['ok']} formats={pk['formats']}")
        return 0
    return 2


if __name__ == "__main__":
    sys.exit(main())
