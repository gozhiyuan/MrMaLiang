"""Run one frozen evaluation case with one arm and record the result.

    python evaluation/run_case.py CASE ARM --maliang PATH/TO/maliang (--fake FAKE_CLAUDE | --live)

ARM is `wrapper` (installed `maliang draft`) or `baseline` (the same bundle bytes, brief, draft skill and
Claude Code flags run directly with `claude -p`, no MalaClaw). Inputs are checked against the hashes frozen
in `evaluation/manifest.json` before anything runs.

`--live` requires a grant in `evaluation/AUTHORIZATION.json` (schema: GRANT_FIELDS). Before anything is
reserved or dispatched, both arms check the grant's qualified MALACLAW_HOME for a supported, non-test
qualification of the exact executable + model. A grant's `max_invocations` is one allowance shared by the arms it
names, enforced by durable reservation files in `evaluation/reservations/<grant>/<n>.json` that are never
deleted or replenished. A reservation left `reserved` (runner died) or `unresolved` (worker cleanup unconfirmed)
blocks every further live dispatch until an operator checks and runs
`run_case.py settle <grant>/<n> --by NAME`.

`--fake` refuses any executable named `claude` so a dry run can never reach a real model. Results go to
`evaluation/runs/<utc>-<case>-<arm>/result.json`.
"""

from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
PROJECT = HERE.parent  # this checkout, whatever its folder is called
REPO_ROOT = PROJECT.parent  # holds the sibling MalaClaw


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
            p = PROJECT / rel
            got = sha_file(p) if p.exists() else "missing"
        if got != want:
            problems.append(f"{rel}: frozen {want[:12]}, found {got[:12]}")
    if not case.get("input_sha256"):
        problems.append("case has no frozen input hashes")
    return problems


def tool_python(maliang: Path) -> str:
    first = maliang.read_text().splitlines()[0]
    return first[2:].strip() if first.startswith("#!") else sys.executable


# Every field is required except `note`; anything else is refused rather than silently unenforced.
GRANT_FIELDS = {"id", "case", "arms", "max_invocations", "wall_seconds", "model", "claude", "home", "token_policy"}
# Tokens are recorded, never capped, by this runner: the grant must say so explicitly.
TOKEN_POLICIES = {"record_only"}
BLOCKING = ("reserved", "unresolved")


class Refused(Exception):
    pass


def _pos_int(v) -> bool:
    return isinstance(v, int) and not isinstance(v, bool) and v > 0


def validate_grant(g: dict) -> list[str]:
    problems = [f"unsupported grant field {k!r}" for k in sorted(set(g) - GRANT_FIELDS - {"note"})]
    problems += [f"grant is missing {k!r}" for k in sorted(GRANT_FIELDS - set(g))]
    if "max_invocations" in g and not _pos_int(g["max_invocations"]):
        problems.append("max_invocations must be a positive integer")
    if "wall_seconds" in g and not _pos_int(g["wall_seconds"]):
        problems.append("wall_seconds must be a positive integer")
    if "token_policy" in g and g["token_policy"] not in TOKEN_POLICIES:
        problems.append(f"token_policy must be one of {sorted(TOKEN_POLICIES)} (token caps are not enforced here)")
    for k in ("id", "model", "claude", "home", "case"):
        if k in g and not (isinstance(g[k], str) and g[k]):
            problems.append(f"{k} must be a non-empty string")
    if "id" in g and isinstance(g["id"], str) and not g["id"].replace("-", "").replace("_", "").isalnum():
        problems.append("id may contain only letters, digits, '-' and '_'")
    if "arms" in g and not (isinstance(g["arms"], list) and g["arms"] and set(g["arms"]) <= {"wrapper", "baseline"}):
        problems.append("arms must be a non-empty list of 'wrapper'/'baseline'")
    return problems


def authorised(case_id: str, arm: str) -> dict:
    p = HERE / "AUTHORIZATION.json"
    if not p.exists():
        raise Refused("no evaluation/AUTHORIZATION.json; refusing live run")
    grants = [g for g in json.loads(p.read_text()).get("grants", [])
              if g.get("case") == case_id and arm in (g.get("arms") or [])]
    if len(grants) != 1:
        raise Refused(f"expected exactly one grant for case {case_id!r} arm {arm!r}, found {len(grants)}")
    problems = validate_grant(grants[0])
    if problems:
        raise Refused("invalid grant: " + "; ".join(problems))
    return grants[0]


def _reservations() -> Path:
    return HERE / "reservations"


class Ledger:
    """Durable invocation reservations. Files are created exclusively and never deleted."""

    def __init__(self):
        _reservations().mkdir(parents=True, exist_ok=True)
        self._lock = open(_reservations() / ".lock", "a")

    def __enter__(self):
        fcntl.flock(self._lock, fcntl.LOCK_EX)
        return self

    def __exit__(self, *exc):
        fcntl.flock(self._lock, fcntl.LOCK_UN)
        self._lock.close()

    @staticmethod
    def blocking() -> list[str]:
        out = []
        for f in sorted(_reservations().glob("*/*.json")):
            try:
                st = json.loads(f.read_text()).get("status")
            except json.JSONDecodeError:
                st = "unreadable"
            if st in BLOCKING or st == "unreadable":
                out.append(f"{f.parent.name}/{f.stem} ({st})")
        return out

    @staticmethod
    def check(grant: dict) -> None:
        blocked = Ledger.blocking()
        if blocked:
            raise Refused("an earlier live dispatch is unresolved: " + ", ".join(blocked) +
                          ". Check that no worker is running, then `run_case.py settle GRANT/N --by NAME`.")
        d = _reservations() / grant["id"]
        used = len(list(d.glob("*.json"))) if d.exists() else 0
        if used >= grant["max_invocations"]:
            raise Refused(f"grant {grant['id']!r} allowance is used up ({used}/{grant['max_invocations']} "
                          "invocations reserved); allowances are never replenished")

    @staticmethod
    def reserve(grant: dict, case: str, arm: str) -> Path:
        d = _reservations() / grant["id"]
        d.mkdir(exist_ok=True)
        for n in range(1, grant["max_invocations"] + 1):
            f = d / f"{n}.json"
            try:
                fd = os.open(f, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
            except FileExistsError:
                continue
            with os.fdopen(fd, "w") as fh:
                json.dump({"status": "reserved", "case": case, "arm": arm, "pid": os.getpid(),
                           "reserved_at": time.time()}, fh)
                fh.flush()
                os.fsync(fh.fileno())
            return f
        raise Refused(f"grant {grant['id']!r} allowance is used up")


def update_reservation(f: Path, **fields) -> None:
    data = {**json.loads(f.read_text()), **fields}
    tmp = f.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=1))
    os.replace(tmp, f)


def settle(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(prog="run_case.py settle")
    ap.add_argument("reservation", help="GRANT/N")
    ap.add_argument("--by", required=True)
    a = ap.parse_args(argv)
    f = _reservations() / f"{a.reservation}.json"
    if not f.exists():
        print(f"no reservation {a.reservation}", file=sys.stderr)
        return 2
    with Ledger():
        update_reservation(f, status="settled", settled_by=a.by, settled_at=time.time())
    print(f"{a.reservation} settled by {a.by}; it stays charged against its grant")
    return 0


PREFLIGHT = r'''
import json, os, sys
from importlib import metadata
from malaclaw import qualify
from malaclaw.adapters.claude_code import ClaudeCodeAdapter
from malaclaw.home import Home
from pathlib import Path
home, exe, model, allow_test = Home(Path(sys.argv[1])), sys.argv[2], sys.argv[3] or None, sys.argv[4] == "1"
adapter = ClaudeCodeAdapter(executable=exe, model=model)
rec = qualify.record_for(home, adapter) if home.qualification_path.exists() else None
ok, why = qualify.check(home, adapter)
if rec and rec.get("test_only") and not allow_test:
    ok, why = False, "test-only qualification record"
print(json.dumps({"ok": ok, "why": why, "config_sha": adapter.config_sha(), "status": (rec or {}).get("status"),
                  "test_only": bool((rec or {}).get("test_only")), "qualified_at": (rec or {}).get("at"),
                  "identity": adapter.executable_identity(),
                  "package_versions": {p: metadata.version(p) for p in ("malaclaw", "mrmaliang")}}))
'''


def preflight(py: str, home: Path, claude: str, model: str, env: dict, allow_test: bool) -> dict:
    """Check, without any model call, that `home` holds a usable qualification for exactly this config."""
    e = {k: v for k, v in env.items() if allow_test or k != "MALACLAW_ALLOW_TEST_QUALIFICATION"}
    p = subprocess.run([py, "-c", PREFLIGHT, str(home), claude, model or "", "1" if allow_test else "0"],
                       capture_output=True, text=True, env=e)
    if p.returncode != 0:
        raise Refused(f"qualification preflight failed: {p.stderr.strip()[-2000:]}")
    q = json.loads(p.stdout)
    if not q["ok"]:
        raise Refused(f"no usable qualification in {home} for {claude} / model {model}: {q['why']}. "
                      f"Qualification is its own authorised step: "
                      f"MALACLAW_HOME={home} malaclaw qualify --live --executable {claude} --model {model}")
    return q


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
        args += ["--sources", *[str(PROJECT / p) for p in case["inputs"]]]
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
from malaclaw.adapters.claude_code import ClaudeCodeAdapter
import hashlib
cmd = ClaudeCodeAdapter(executable=sys.argv[3], model=sys.argv[4] or None).build_command(work, brief.PROMPT, None)
sha = lambda b: hashlib.sha256(b).hexdigest()
print(json.dumps({"cmd": cmd, "identities": {
    "model": sys.argv[4] or None, "prompt_sha256": sha(brief.PROMPT.encode()),
    "brief_sha256": sha((work / "brief.md").read_bytes()), "skill_sha256": sha((work / "skill.md").read_bytes()),
    "bundle_sha256": b.sha()}}))
'''
    c = dict(case)
    if case.get("repo"):
        c["repo_abs"] = str((HERE / case["repo"]).resolve())
    else:
        c["inputs_abs"] = [str(PROJECT / p) for p in case["inputs"]]
    (work / "out").mkdir(parents=True)
    model = env.get("MALIANG_MODEL", "")
    p = subprocess.run([py, "-c", prep, json.dumps(c), str(work), claude, model], capture_output=True, text=True,
                       env=env)
    if p.returncode != 0:
        raise RuntimeError(f"baseline preparation failed: {p.stderr[-2000:]}")
    spec = json.loads(p.stdout)
    cmd = spec["cmd"]
    t0 = time.time()
    code, cleanup = run_guarded(py, cmd, work, env, wall)
    elapsed = time.time() - t0
    usage = json.loads(subprocess.run([py, "-c", (
        "import json,sys; from pathlib import Path; from malaclaw.adapters.claude_code import ClaudeCodeAdapter as A; "
        "r=A(executable=sys.argv[2]).parse_events(Path(sys.argv[1])); "
        "print(json.dumps({'known': r.known, 'turns': r.turns, 'input_tokens': r.input_tokens, "
        "'output_tokens': r.output_tokens, 'cache_read_tokens': r.cache_read_tokens}))"),
        str(work / "events.jsonl"), claude], capture_output=True, text=True, env=env).stdout or "{}")
    usage["complete"] = code == 0 and bool(usage.get("known"))
    m = work / "out" / "manuscript.md"
    return {"exit_code": code, "cleanup": cleanup, "elapsed_seconds": round(elapsed, 1),
            "manuscript": str(m) if m.exists() else None,
            "delivery": ("files" if code == 0 else "partial_files") if m.exists() else "none",
            "manuscript_sha256": sha_file(m) if m.exists() else None,
            "usage": usage, "command": cmd[:1] + ["-p", "<prompt>"] + cmd[3:], "identities": spec["identities"]}


GRACE = 90  # beyond the guardian's own hard deadline


def group_gone(pgid: int, timeout: float = 5.0) -> bool:
    """True once no process is left in the (reaped) guardian's process group. Signal 0 delivers nothing."""
    deadline = time.time() + timeout
    while True:
        try:
            os.killpg(pgid, 0)
        except ProcessLookupError:
            return True
        except PermissionError:
            pass  # only zombies awaiting their reaper remain, or a member we cannot signal
        if time.time() > deadline:
            return False
        time.sleep(0.1)


def run_guarded(py: str, cmd: list[str], work: Path, env: dict, wall: int) -> tuple[int | str, str]:
    """Run the baseline worker under MalaClaw's guardian: own process group, hard deadline, whole-group cleanup
    on exit, timeout, interruption or loss of this runner. Returns (exit code or 'timeout'/'interrupted',
    'confirmed'|'unconfirmed')."""
    r, w = os.pipe()
    gcmd = [py, "-m", "malaclaw.guardian", str(r), str(time.time() + wall), str(work / "launch.json"),
            str(os.getpid()), "--", *cmd]
    interrupted = []

    def on_signal(signum, _frame):
        interrupted.append(signum)

    old = {s: signal.signal(s, on_signal) for s in (signal.SIGINT, signal.SIGTERM)}
    try:
        with open(work / "events.jsonl", "wb") as ev, open(work / "stderr.log", "wb") as er:
            g = subprocess.Popen(gcmd, cwd=work, stdout=ev, stderr=er, stdin=subprocess.DEVNULL, env=env,
                                 process_group=0, pass_fds=(r,))
        os.close(r)
        os.write(w, b"G")
        os.close(w)
        hard = time.time() + wall + GRACE
        sent = False
        while g.poll() is None:
            if interrupted and not sent:
                os.kill(g.pid, signal.SIGTERM)  # the guardian cleans up its group and exits 143
                sent = True
            if time.time() > hard:
                os.killpg(g.pid, signal.SIGKILL)  # leader not yet reaped: the group id is still ours
            time.sleep(0.1)
    finally:
        for s, h in old.items():
            signal.signal(s, h)
    try:
        marker = json.loads((work / "launch.json").read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        marker = {}
    rc = marker["worker_rc"] if marker.get("cleanup") == "group_killed" else g.returncode
    cleanup = "confirmed" if group_gone(g.pid) else "unconfirmed"
    if interrupted:
        return "interrupted", cleanup
    return ("timeout" if rc == 124 else rc), cleanup


def main(argv=None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    if argv[:1] == ["settle"]:
        return settle(argv[1:])
    ap = argparse.ArgumentParser()
    ap.add_argument("case")
    ap.add_argument("arm", choices=["wrapper", "baseline"])
    ap.add_argument("--maliang", required=True, type=Path)
    mode = ap.add_mutually_exclusive_group(required=True)
    mode.add_argument("--fake", help="path to a fake claude executable (dry run)")
    mode.add_argument("--live", action="store_true")
    ap.add_argument("--home", type=Path, help="fake runs only: MALACLAW_HOME (default: fresh temp dir); "
                                              "live runs use the grant's qualified home")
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
    py = tool_python(args.maliang)
    grant, reservation = None, None
    if args.fake:
        if Path(args.fake).name == "claude":
            print("--fake must not be the real claude executable", file=sys.stderr)
            return 2
        claude, model = str(Path(args.fake).resolve()), env.get("MALIANG_MODEL", "")
        env.update({"MALACLAW_FORBID_REAL_CLAUDE": "1", "MALIANG_CLAUDE": claude,
                    "MALACLAW_ALLOW_TEST_QUALIFICATION": "1"})
        wall = 120
        home = args.home or Path(tempfile.mkdtemp(prefix="eval-home-"))
        env["MALACLAW_HOME"] = str(home)
        subprocess.run([py, "-c",
                        "import os; from malaclaw import qualify; from malaclaw.home import get_home; "
                        "from malaclaw.adapters.claude_code import ClaudeCodeAdapter as A; "
                        "qualify.write_test_qualification(get_home().ensure(), "
                        "A(executable=os.environ['MALIANG_CLAUDE'], model=os.environ.get('MALIANG_MODEL') or None))"],
                       check=True, env=env)
    else:
        env.pop("MALACLAW_ALLOW_TEST_QUALIFICATION", None)
        try:
            grant = authorised(args.case, args.arm)
            home = Path(grant["home"]).expanduser()
            if args.home and args.home.resolve() != home.resolve():
                raise Refused("--home differs from the grant's qualified home")
            claude, model, wall = grant["claude"], grant["model"], grant["wall_seconds"]
            with Ledger() as ledger_lock:
                ledger_lock.check(grant)
                qual = preflight(py, home, claude, model, env, allow_test=False)
                reservation = ledger_lock.reserve(grant, args.case, args.arm)
        except Refused as e:
            print(f"refusing live run: {e}", file=sys.stderr)
            return 3
        env.update({"MALIANG_CLAUDE": claude, "MALIANG_MODEL": model, "MALIANG_WALL_SECONDS": str(wall),
                    "MALACLAW_HOME": str(home)})
    if args.fake:
        try:
            qual = preflight(py, home, claude, model, env, allow_test=True)
        except Refused as e:
            print(f"refusing fake run: {e}", file=sys.stderr)
            return 3
    out = HERE / "runs" / f"{time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())}-{args.case}-{args.arm}"
    out.mkdir(parents=True)
    if reservation:
        update_reservation(reservation, status="reserved", result=str(out / "result.json"))
    try:
        if args.arm == "wrapper":
            res = run_wrapper(case, args.maliang, home, env)
        else:
            res = run_baseline(case, args.maliang, claude, out / "workspace", env, wall)
    except BaseException as e:
        if reservation:  # dispatch may have happened: the reservation stays charged and blocking
            update_reservation(reservation, status="unresolved", error=repr(e)[:500])
        raise
    record = {"case": args.case, "arm": args.arm, "mode": "fake" if args.fake else "live", "dispatched": True,
              "manifest_sha256": sha_file(HERE / "manifest.json"), "home": str(home), "model": model or None,
              "qualification": {k: qual[k] for k in ("config_sha", "status", "test_only", "qualified_at", "identity")},
              "package_versions": qual["package_versions"], "checkout_commits": checkout_commits(),
              "grant": grant, "reservation": {"path": str(reservation), "slot": int(reservation.stem)} if reservation else None,
              "human_interventions": [], **res}
    (out / "result.json").write_text(json.dumps(record, indent=1))
    if reservation:
        unresolved = res.get("cleanup") == "unconfirmed"
        invocations = (res.get("usage", {}).get("invocations") or {}).get("value")
        if invocations is not None and invocations > 1:  # one reservation charges exactly one invocation
            unresolved = True
            print(f"the run used {invocations} invocations against one reservation", file=sys.stderr)
        update_reservation(reservation, status="unresolved" if unresolved else "completed",
                           exit_code=res.get("exit_code"), usage=res.get("usage"), ended_at=time.time())
        if unresolved:
            print("the reservation is unresolved; further live dispatch is blocked until it is checked and settled",
                  file=sys.stderr)
            return 4
    print(out / "result.json")
    return 0 if res.get("manuscript") else 4


def checkout_commits() -> dict:
    out = {}
    for name, path in (("MalaClaw", REPO_ROOT / "MalaClaw"), ("MrMaLiang", PROJECT)):
        p = subprocess.run(["git", "-C", str(path), "rev-parse", "HEAD"], capture_output=True, text=True)
        out[name] = p.stdout.strip() or None
    return out


if __name__ == "__main__":
    sys.exit(main())
