"""Run one frozen evaluation case with one arm and record the result.

    python evaluation/run_case.py CASE ARM --maliang PATH/TO/maliang (--fake FAKE_CLAUDE | --live)

ARM is `wrapper` (installed `maliang draft`) or `baseline` (the same bundle bytes, brief, draft skill and
Claude Code flags run directly with `claude -p`, no MalaClaw). Inputs are checked against the hashes frozen
in `evaluation/manifest.json` before anything runs.

`--live` requires `evaluation/AUTHORIZATION.json` naming this case and arm with numeric allowances; without
it the runner refuses. `--fake` refuses any executable named `claude` so a dry run can never reach a real
model. Results go to `evaluation/runs/<utc>-<case>-<arm>/result.json`.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[1]


def sha_file(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()


def git_blob_sha(repo: Path, commit: str, path: str) -> str:
    data = subprocess.run(["git", "-C", str(repo), "show", f"{commit}:{path}"], capture_output=True, check=True).stdout
    return hashlib.sha256(data).hexdigest()


def verify_inputs(case: dict) -> list[str]:
    problems = []
    for rel, want in case.get("input_sha256", {}).items():
        if case.get("repo"):
            got = git_blob_sha((HERE / case["repo"]).resolve(), case["commit"], rel)
        else:
            p = REPO_ROOT / "MrMaLiang" / rel
            got = sha_file(p) if p.exists() else "missing"
        if got != want:
            problems.append(f"{rel}: frozen {want[:12]}, found {got[:12]}")
    if not case.get("input_sha256"):
        problems.append("case has no frozen input hashes")
    return problems


def tool_python(maliang: Path) -> str:
    first = maliang.read_text().splitlines()[0]
    return first[2:].strip() if first.startswith("#!") else sys.executable


def authorised(case_id: str, arm: str) -> dict | None:
    p = HERE / "AUTHORIZATION.json"
    if not p.exists():
        return None
    auth = json.loads(p.read_text())
    for grant in auth.get("grants", []):
        if grant.get("case") == case_id and arm in grant.get("arms", []) and grant.get("max_invocations"):
            return grant
    return None


def usage_from_db(home: Path, run_id: str) -> dict:
    db = sqlite3.connect(home / "malaclaw.db")
    rows = db.execute("SELECT u.kind, SUM(u.value), MIN(u.known) FROM usage u JOIN attempts a ON a.id=u.attempt_id "
                      "WHERE a.run_id=? GROUP BY u.kind", (run_id,)).fetchall()
    return {k: {"value": v, "known": bool(known)} for k, v, known in rows}


def run_wrapper(case: dict, maliang: Path, home: Path, env: dict) -> dict:
    args = [str(maliang), "draft", case["question"], "--type", case["type"], "--length", str(case["length_words"])]
    if case.get("repo"):
        args += ["--repo", f"{(HERE / case['repo']).resolve()}@{case['commit']}:{','.join(case['paths'])}"]
    else:
        args += ["--sources", *[str(REPO_ROOT / "MrMaLiang" / p) for p in case["inputs"]]]
    t0 = time.time()
    p = subprocess.run(args, capture_output=True, text=True, env=env)
    elapsed = time.time() - t0
    run_id = p.stdout.split()[0] if p.stdout.strip() else None
    manuscript = next((l.split(": ", 1)[1] for l in p.stdout.splitlines() if l.strip().startswith("manuscript (")), None)
    status = next((l.split("(")[1].split(")")[0] for l in p.stdout.splitlines() if l.strip().startswith("manuscript (")), None)
    return {"exit_code": p.returncode, "stdout": p.stdout[-4000:], "stderr": p.stderr[-4000:], "run_id": run_id,
            "elapsed_seconds": round(elapsed, 1), "manuscript": manuscript, "delivery": status or "none",
            "manuscript_sha256": sha_file(Path(manuscript)) if manuscript and Path(manuscript).exists() else None,
            "usage": usage_from_db(home, run_id) if run_id else {}}


def run_baseline(case: dict, maliang: Path, claude: str, work: Path, env: dict, wall: int) -> dict:
    py = tool_python(maliang)
    prep = r'''
import json, sys
from pathlib import Path
from mrmaliang import brief
from mrmaliang.sources import RepoSpec, prepare_bundle
case, work = json.loads(sys.argv[1]), Path(sys.argv[2])
repo = RepoSpec(case["repo_abs"], case["commit"], case["paths"]) if case.get("repo") else None
b = prepare_bundle([Path(p) for p in case.get("inputs_abs", [])], work / "sources", repo=repo)
(work / "brief.md").write_text(brief.draft_brief(case["question"], "researchers", case["type"], case["length_words"], b))
(work / "skill.md").write_text(brief.skill_text("draft"))
from malaclaw.adapters.claude_code import ARG_TEMPLATE
print(json.dumps({"prompt": brief.PROMPT, "flags": ARG_TEMPLATE}))
'''
    c = dict(case)
    if case.get("repo"):
        c["repo_abs"] = str((HERE / case["repo"]).resolve())
    else:
        c["inputs_abs"] = [str(REPO_ROOT / "MrMaLiang" / p) for p in case["inputs"]]
    (work / "out").mkdir(parents=True)
    spec = json.loads(subprocess.run([py, "-c", prep, json.dumps(c), str(work)], capture_output=True, text=True,
                                     check=True, env=env).stdout)
    cmd = [claude, "-p", spec["prompt"], *spec["flags"]]
    t0 = time.time()
    with open(work / "events.jsonl", "wb") as ev, open(work / "stderr.log", "wb") as er:
        try:
            p = subprocess.run(cmd, cwd=work, stdout=ev, stderr=er, env=env, timeout=wall)
            code = p.returncode
        except subprocess.TimeoutExpired:
            code = "timeout"
    elapsed = time.time() - t0
    usage = json.loads(subprocess.run([py, "-c", (
        "import json,sys; from pathlib import Path; from malaclaw.adapters.claude_code import ClaudeCodeAdapter as A; "
        "r=A(executable=sys.argv[2]).parse_events(Path(sys.argv[1])); "
        "print(json.dumps({'known': r.known, 'turns': r.turns, 'input_tokens': r.input_tokens, "
        "'output_tokens': r.output_tokens, 'cache_read_tokens': r.cache_read_tokens}))"),
        str(work / "events.jsonl"), claude], capture_output=True, text=True, env=env).stdout or "{}")
    m = work / "out" / "manuscript.md"
    return {"exit_code": code, "elapsed_seconds": round(elapsed, 1), "manuscript": str(m) if m.exists() else None,
            "delivery": "files" if m.exists() else "none", "manuscript_sha256": sha_file(m) if m.exists() else None,
            "usage": usage, "command": cmd[:1] + ["-p", "<prompt>"] + cmd[3:]}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("case")
    ap.add_argument("arm", choices=["wrapper", "baseline"])
    ap.add_argument("--maliang", required=True, type=Path)
    mode = ap.add_mutually_exclusive_group(required=True)
    mode.add_argument("--fake", help="path to a fake claude executable (dry run)")
    mode.add_argument("--live", action="store_true")
    ap.add_argument("--home", type=Path, help="MALACLAW_HOME for the wrapper arm (default: fresh temp dir)")
    args = ap.parse_args(argv)

    manifest = json.loads((HERE / "manifest.json").read_text())
    case = next((c for c in manifest["cases"] if c["id"] == args.case), None)
    if case is None or str(case.get("status", "")).startswith("INPUTS PENDING"):
        print(f"case {args.case!r} is not frozen", file=sys.stderr)
        return 2
    problems = verify_inputs(case)
    if problems:
        print("frozen inputs do not match:\n  " + "\n  ".join(problems), file=sys.stderr)
        return 2
    env = dict(os.environ)
    if args.fake:
        if Path(args.fake).name == "claude":
            print("--fake must not be the real claude executable", file=sys.stderr)
            return 2
        claude = str(Path(args.fake).resolve())
        env.update({"MALACLAW_FORBID_REAL_CLAUDE": "1", "MALIANG_CLAUDE": claude,
                    "MALACLAW_ALLOW_TEST_QUALIFICATION": "1"})
        wall = 120
    else:
        grant = authorised(args.case, args.arm)
        if grant is None:
            print("no authorisation for this case/arm in evaluation/AUTHORIZATION.json; refusing live run",
                  file=sys.stderr)
            return 3
        claude = grant.get("claude", "claude")
        env["MALIANG_CLAUDE"] = claude
        if grant.get("model"):
            env["MALIANG_MODEL"] = grant["model"]
        wall = int(grant.get("wall_seconds", 2400))
        env["MALIANG_WALL_SECONDS"] = str(wall)
    out = HERE / "runs" / f"{time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())}-{args.case}-{args.arm}"
    out.mkdir(parents=True)
    home = args.home or Path(tempfile.mkdtemp(prefix="eval-home-"))
    env["MALACLAW_HOME"] = str(home)
    if args.fake:
        subprocess.run([tool_python(args.maliang), "-c",
                        "import os; from malaclaw import qualify; from malaclaw.home import get_home; "
                        "from malaclaw.adapters.claude_code import ClaudeCodeAdapter as A; "
                        "qualify.write_test_qualification(get_home().ensure(), A(executable=os.environ['MALIANG_CLAUDE']))"],
                       check=True, env=env)
    if args.arm == "wrapper":
        res = run_wrapper(case, args.maliang, home, env)
    else:
        res = run_baseline(case, args.maliang, claude, out / "workspace", env, wall)
    record = {"case": args.case, "arm": args.arm, "mode": "fake" if args.fake else "live",
              "manifest_sha256": sha_file(HERE / "manifest.json"), "home": str(home),
              "human_interventions": [], **res}
    (out / "result.json").write_text(json.dumps(record, indent=1))
    print(out / "result.json")
    return 0 if res.get("manuscript") else 4


if __name__ == "__main__":
    sys.exit(main())
