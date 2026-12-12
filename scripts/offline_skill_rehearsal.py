"""Offline rehearsal of the research skills in `skills/`, driven only through the `mrmaliang` CLI.

A deterministic fake model plays the author and the reviewer: it copies canned outputs from
`tests/fixtures/rehearsal/` and never calls a model. The rehearsal follows the skills' procedures:

    evidence  doctor, prepare-sources, validate-bundle
    draft     fake author writes a seeded bad draft; validate-manuscript fails, validate-assets passes
    review    validate-claims on an empty ledger lists the obligations; the fake reviewer's ledger covers
              exactly those; validate-claims fails on the reviewer's findings
    revise    fake author fixes the draft; validate-manuscript passes
    review    fresh review of the revision; validate-claims passes
    readiness the four gates rerun, each pass rerun with its canonical reports/ path; validate-readiness fails on unverified source identity,
              a sandboxed digest-bound test record is added, validate-readiness passes
    package   render, with a tool record whose pdf_engine is null, is an HTML-only producer pass with delivery
              partial (never counted as a pass); package is declared but not implemented, so it is not run
    blocked   validate-manuscript with no Pandoc on PATH is blocked (exit 3)

It must run where MalaClaw is not installed (CI's standalone job). With --block-malaclaw it shadows the
`malaclaw` package for every CLI run, for environments where it is installed. MalaClaw is looked for with
`importlib.util.find_spec` in the CLI's interpreter, which runs none of its code. Every report is checked
against the report schema, its operation and the exit code. Every report goes to a fresh run directory;
nothing is deleted before a run. The seeded draft, first review, first readiness and blocked runs must carry
exactly their expected error findings; the obligation-discovery runs are checked by the obligations they list. Validation needs Pandoc on
PATH. Nothing here opens a network connection, and every CLI run gets dead proxy settings.

Exit codes: 0 every step matched the expected outcome, 1 a step did not, 2 MalaClaw is importable or the
arguments are wrong, 3 the environment is missing a required tool (doctor reported blocked).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

from jsonschema import Draft202012Validator

ROOT = Path(__file__).resolve().parent.parent
MANIFEST = ROOT / "src" / "mrmaliang" / "contract" / "validators.json"
FIXTURES = ROOT / "tests" / "fixtures"
CANNED = FIXTURES / "rehearsal"
SOURCES = ("notes.txt", "paper.md")  # prepare-sources keys them src01, src02 in path order
STATUS = {0: "pass", 1: "fail", 2: "invalid", 3: "blocked", 4: "error"}
DEAD_PROXY = "http://127.0.0.1:9"
PROXY_VARS = ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "FTP_PROXY")
SHADOW = 'raise ModuleNotFoundError("No module named \'malaclaw\'", name="malaclaw")\n'


def _no_network(*_args, **_kwargs):
    raise OSError("the offline rehearsal opens no network connections")


def _comparable(step: dict) -> tuple:
    """What an accepted run and its promotion rerun must share: status, findings and input digests."""
    findings = sorted(json.dumps(f, sort_keys=True) for f in step["findings"])
    return step["status"], findings, sorted(step["inputs"].items())


def _sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


class FakeModel:
    """Deterministic stand-in for the author and reviewer sessions. `act` copies the canned files for one
    role and step into the project, replacing what is there. No model is called."""

    def __init__(self, canned: Path):
        self.canned = canned

    def act(self, role: str, step: str, dest: Path) -> list[str]:
        source = self.canned / role / step
        written = []
        for path in sorted(p for p in source.rglob("*") if p.is_file()):
            rel = path.relative_to(source)
            (dest / rel).parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(path, dest / rel)
            written.append(f"{rel.as_posix()} ({_sha(path)[:12]})")
        return written

    def obligations(self, role: str, step: str) -> set[str]:
        lines = (self.canned / role / step / "claims.jsonl").read_text(encoding="utf-8").splitlines()
        return {json.loads(line)["obligation"] for line in lines if line.strip()}


class Rehearsal:
    def __init__(self, cli: Path, work: Path, env: dict[str, str]):
        self.cli = cli
        self.work = work
        self.env = env
        manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
        schemas = {entry["report_schema"] for entry in manifest["validators"]}
        assert len(schemas) == 1, schemas
        self.schema = Draft202012Validator(json.loads((MANIFEST.parent / schemas.pop()).read_text(encoding="utf-8")))
        self.entries = {entry["command"][1]: entry for entry in manifest["validators"]}
        self.project = work / "project"
        self.runs = work / "runs"
        self.steps: list[dict] = []
        self.mismatches: list[str] = []
        self.run_count = 0

    def note(self, label: str, text: str) -> None:
        self.steps.append({"label": label, "note": text})
        print(f"     {label}: {text}")

    def new_run_dir(self, label: str, verb: str) -> Path:
        """A fresh directory for one CLI run. Report paths are never reused and nothing is deleted before a
        run: the CLI's own containment checks handle any collision."""
        self.run_count += 1
        run_dir = self.runs / f"{self.run_count:02d}-{label.replace(' ', '-')}-{verb}"
        run_dir.mkdir(parents=True)  # fails if it exists: a run directory is never reused
        return run_dir

    def run(self, label: str, verb: str, expect: str, env: dict[str, str] | None = None,
            report: Path | None = None, **paths: Path) -> dict:
        """Run one verb. The report goes to a fresh run directory, or to `report` when promoting a gate pass to
        its canonical path (the CLI's own checked writer does that write; nothing else touches the path)."""
        entry = self.entries[verb]
        if not entry["implemented"]:  # the skills never run an unimplemented entry
            raise AssertionError(f"{verb} is not implemented; the rehearsal must not run it")
        inputs = dict(paths)
        if report is None:
            run_dir = self.new_run_dir(label, verb)
            report = run_dir / f"{verb}.json"
            if "{out_dir}" in entry["command"]:
                paths.setdefault("out_dir", run_dir / "out")
        paths["report"] = report
        argv = [str(self.cli)]
        for arg in entry["command"][1:]:
            argv.append(str(paths[arg[1:-1]]) if arg.startswith("{") else arg)
        try:
            proc = subprocess.run(argv, env=env or self.env, capture_output=True, text=True,
                                  timeout=entry["timeout_seconds"])
            code, stderr = proc.returncode, proc.stderr.strip()
        except subprocess.TimeoutExpired:
            code, stderr = None, f"timed out after {entry['timeout_seconds']} s"
        status = STATUS.get(code, "error")  # a timeout, a signal or an unknown code is an error
        report, problem = self.read_report(paths["report"], verb, status)
        if problem:
            status = "error"
            stderr = f"{problem}; {stderr}"
        findings = report.get("findings", []) if report else []
        step = {
            "label": label, "verb": f"mrmaliang.{verb}", "gate": entry["gate"], "exit": code,
            "status": status, "expected": expect, "delivery": (report or {}).get("delivery"),
            "errors": [f"{f['id']}: {f['message']}" for f in findings if f.get("severity") == "error"],
            "warnings": [f"{f['id']}: {f['message']}" for f in findings if f.get("severity") == "warning"],
            "inputs": {f"{row['name']}/{row['path']}": row["sha256"] for row in (report or {}).get("inputs", [])},
            "outputs": sorted(row["path"] for row in (report or {}).get("outputs", [])),
            "report": str(paths["report"]),
        }
        self.steps.append(step)
        if status != expect:
            self.mismatches.append(f"{label}: mrmaliang {verb} was {status} (exit {code}), expected "
                                   f"{expect}; stderr: {stderr}")
        kind = "gate" if entry["gate"] else "producer"
        extra = f", delivery {step['delivery']}" if step["delivery"] else ""
        mark = "ok  " if status == expect else "FAIL"
        print(f"{mark} {label}: mrmaliang {verb} [{kind}] exit {code} {status}{extra}")
        for error in step["errors"]:
            print(f"       error {error}")
        step["findings"] = findings
        step["tools"] = (report or {}).get("tools", {})
        step["paths"] = {name: str(path) for name, path in inputs.items()}
        return step

    def promote(self, step: dict, verb: str) -> dict | None:
        """research-readiness: put an accepted gate pass at the canonical path validate-readiness reads by
        rerunning the same deterministic gate with `--report <project>/reports/<verb>.json`. The CLI's checked
        writer does the write (it refuses a path that aliases an input). Nothing is ever copied. The rerun must
        give the same status, findings and input digests as the accepted run; if the CLI refuses, stop."""
        if step["status"] != "pass" or step["verb"] != f"mrmaliang.{verb}":
            self.mismatches.append(f"{step['label']}: refusing to promote a {step['status']} {step['verb']} report")
            return None
        reports = self.project / "reports"
        try:
            plain = stat.S_ISDIR(os.lstat(reports).st_mode)  # lstat: a symlink is never followed
        except OSError:
            plain = False
        if not plain:
            self.mismatches.append(f"{step['label']}: {reports} is not a plain directory (a symlink or missing); "
                                   "not promoted")
            return None
        canonical = reports / f"{verb}.json"
        rerun = self.run(f"{step['label']} promote", verb, "pass", report=canonical,
                         **{name: Path(path) for name, path in step["paths"].items()})
        if rerun["status"] != "pass":
            self.mismatches.append(f"{step['label']}: the CLI did not write {canonical} ({rerun['status']}); "
                                   "not promoted, and never copied")
        elif _comparable(rerun) != _comparable(step):
            self.mismatches.append(f"{step['label']}: the rerun at {canonical} differs from the accepted run")
        return rerun

    def read_report(self, path: Path, verb: str, status: str) -> tuple[dict | None, str | None]:
        """The report, and why it cannot be trusted (None if it can): it must exist, parse, validate against
        the report schema, name the verb that ran and carry the status the exit code gives."""
        try:
            report = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            return None, f"no usable report at {path}: {exc}"
        errors = sorted(self.schema.iter_errors(report), key=lambda e: list(e.path))
        if errors:
            return None, f"report does not validate against the report schema: {errors[0].message}"
        if report["operation"] != f"mrmaliang.{verb}":
            return None, f"report is for {report['operation']}, not mrmaliang.{verb}"
        if report["status"] != status:
            return None, f"report status {report['status']} disagrees with the exit code ({status})"
        return report, None

    def expect_errors(self, step: dict, expected: list[tuple[str, str]]) -> None:
        """The step's error findings are exactly `expected`: one (id, message fragment) pair per finding."""
        actual = [f for f in step["findings"] if f.get("severity") == "error"]
        unmatched = list(actual)
        for check, fragment in expected:
            match = next((f for f in unmatched if f["id"] == check and fragment in f["message"]), None)
            if match is None:
                self.mismatches.append(f"{step['label']}: {step['verb']} lacks the error {check}: ...{fragment}...")
            else:
                unmatched.remove(match)
        for f in unmatched:
            self.mismatches.append(f"{step['label']}: {step['verb']} has an unexpected error {f['id']}: {f['message']}")

    def gate_paths(self, verb: str) -> dict[str, Path]:
        p = self.project
        base = {"validate-bundle": {"bundle": p / "bundle"},
                "validate-manuscript": {"manuscript": p / "manuscript.md", "bundle": p / "bundle"},
                "validate-claims": {"manuscript": p / "manuscript.md", "claims": p / "claims.jsonl",
                                    "bundle": p / "bundle"},
                "validate-assets": {"manuscript": p / "manuscript.md", "assets": p / "assets"}}[verb]
        return base

    def discover_obligations(self, label: str) -> set[str]:
        """research-review step 1: validate-claims on an empty ledger lists every obligation. As in the skill,
        the empty ledger and the report live in the same new run directory (<run>/empty.jsonl,
        <run>/obligations.json)."""
        run_dir = self.new_run_dir(f"{label} obligations", "validate-claims")
        empty = run_dir / "empty.jsonl"
        empty.write_text("")
        paths = {**self.gate_paths("validate-claims"), "claims": empty}
        step = self.run(f"{label} obligations", "validate-claims", "fail", report=run_dir / "obligations.json",
                        **paths)
        return {f["claim_ref"] for f in step["findings"]
                if f.get("id") == "claims.coverage" and f.get("severity") == "error" and f.get("claim_ref")}


# Finds the top-level package without importing it: find_spec on a top-level name executes no package code.
PROBE = ("import importlib.util, json, sys; spec = importlib.util.find_spec('malaclaw'); "
         "sys.stdout.write(json.dumps(None if spec is None else "
         "{'origin': spec.origin, 'locations': list(spec.submodule_search_locations or [])}))")


def _malaclaw_state(cli: Path, env: dict[str, str], shadow: Path | None = None) -> str | None:
    """None if the CLI's interpreter under `env` cannot reach MalaClaw (absent, or only `shadow` is found);
    otherwise where it is. Discovery only: no MalaClaw code runs."""
    python = cli.parent / "python"
    interpreter = str(python) if python.exists() else sys.executable
    # Same interpreter, environment and sys.path[0] (the script's directory) as the CLI's console script.
    proc = subprocess.run([interpreter, "-c", PROBE], env=env, cwd=cli.parent, capture_output=True, text=True,
                          timeout=60)
    if proc.returncode != 0:
        return f"probe failed: {proc.stderr.strip()}"
    found = json.loads(proc.stdout)
    if found is None:
        return None
    where = [found["origin"], *found["locations"]]
    if shadow is not None and all(w and Path(w).resolve().is_relative_to(shadow.resolve()) for w in where):
        return None
    return ", ".join(w for w in where if w) or "importable"


def rehearse(r: Rehearsal, model: FakeModel) -> int:
    project, runs = r.project, r.runs
    sources = r.work / "sources"
    for path in (project / "reports", runs, sources):
        path.mkdir(parents=True)
    for name in SOURCES:
        shutil.copyfile(FIXTURES / name, sources / name)

    print("== research-evidence")
    doctor = r.run("evidence", "doctor", "pass")
    if doctor["status"] == "blocked":
        print("blocked: a required tool is missing (see doctor above); the rehearsal needs Pandoc on PATH")
        return 3
    prep = r.run("evidence", "prepare-sources", "pass", sources=sources, out_dir=project / "bundle")
    if prep["delivery"] != "complete":
        r.mismatches.append(f"evidence: prepare-sources delivery was {prep['delivery']}, expected complete")
    r.run("evidence", "validate-bundle", "pass", **r.gate_paths("validate-bundle"))

    print("== research-draft (seeded bad draft)")
    r.note("draft", "fake author wrote " + ", ".join(model.act("author", "draft", project)))
    (project / "assets").mkdir()
    draft = r.run("draft", "validate-manuscript", "fail", **r.gate_paths("validate-manuscript"))
    r.expect_errors(draft, [("manuscript.structure-and-citations",
                             "locator 'll. 40' out of range for src02 (5 lines) (cite:2, s:2)")])
    r.run("draft", "validate-assets", "pass", **r.gate_paths("validate-assets"))

    for label, step, expect in (("review-1", "review-1", "fail"), ("review-2", "review-2", "pass")):
        if label == "review-2":
            print("== research-revise")
            r.note("revise", "fake author wrote " + ", ".join(model.act("author", "revise", project)))
            revised = r.run("revise", "validate-manuscript", "pass", **r.gate_paths("validate-manuscript"))
            current = _sha(project / "manuscript.md")
            if not (revised["inputs"].get("manuscript/.") == current != draft["inputs"].get("manuscript/.")):
                r.mismatches.append("revise: the manuscript pass is not on the revised manuscript's digest")
            r.run("revise", "validate-assets", "pass", **r.gate_paths("validate-assets"))
        print(f"== research-review ({label})")
        (project / "claims.jsonl").unlink(missing_ok=True)  # a changed manuscript needs a fresh ledger
        discovered = r.discover_obligations(label)
        assessed = model.obligations("reviewer", step)
        if discovered != assessed:
            r.mismatches.append(f"{label}: the ledger covers {sorted(assessed)}, the gate listed {sorted(discovered)}")
        r.note(label, f"{len(discovered)} obligations discovered; fake reviewer wrote "
               + ", ".join(model.act("reviewer", step, project)))
        claims = r.run(label, "validate-claims", expect, **r.gate_paths("validate-claims"))
        r.expect_errors(claims, [] if expect == "pass" else [
            ("claims.supported-verdict", "support:s:2: a supported verdict is required"),
            ("claims.supported-verdict", "cite:2: a supported verdict is required")])

    print("== research-readiness")
    for verb in ("validate-bundle", "validate-manuscript", "validate-claims", "validate-assets"):
        r.promote(r.run("readiness", verb, "pass", **r.gate_paths(verb)), verb)
    readiness = {"project": project}
    first = r.run("readiness", "validate-readiness", "fail", **readiness)
    r.expect_errors(first, [("readiness.citation_identity", "unverified source identity: src01, src02")])
    # Test input only: a sandboxed, digest-bound record shows how attestation affects readiness. The skills
    # forbid agents from writing trust files; a real guarantee needs the runner to protect them.
    inventory = json.loads((project / "bundle" / "inventory.json").read_text(encoding="utf-8"))
    (project / "attestations.jsonl").write_text("".join(
        json.dumps({"kind": "source", "target": e["key"], "by": "rehearsal-person", "sha": e["sha256"], "at": 0})
        + "\n" for e in inventory))
    r.note("readiness", "test input: a sandboxed, digest-bound attestation record for "
           + ", ".join(e["key"] for e in inventory) + " (agents never write trust files)")
    r.run("readiness", "validate-readiness", "pass", **readiness)

    print("== research-package")
    # The PDF engine is isolated with a tool record whose pdf_engine is null, so render is HTML only with
    # delivery partial on any machine and no PDF engine or cache is touched. PATH stays as it is, so a Pandoc
    # wrapper keeps its shell. The record freezes the Pandoc doctor just probed (path, file hash, version).
    pandoc = shutil.which("pandoc", path=r.env.get("PATH"))
    render_env = dict(r.env)
    if pandoc is None or not doctor["tools"].get("pandoc"):
        r.mismatches.append("package: no Pandoc found for the render tool record")
    else:
        home = r.work / "render-home"
        home.mkdir()
        record = {"pandoc": {"path": str(Path(pandoc).absolute()), "sha256": _sha(Path(pandoc).resolve()),
                             "version": doctor["tools"]["pandoc"]}, "pdf_engine": None}
        (home / "tools.json").write_text(json.dumps(record, indent=1))
        render_env["MRMALIANG_HOME"] = str(home)
    rendered = r.run("package", "render", "pass", env=render_env, manuscript=project / "manuscript.md",
                     assets=project / "assets")
    if rendered["delivery"] != "partial" or "manuscript.html" not in rendered["outputs"] or not any(
            w.startswith("render.pdf: No PDF engine found") for w in rendered["warnings"]):
        r.mismatches.append(f"package: expected an HTML-only partial render, got delivery {rendered['delivery']}, "
                            f"outputs {rendered['outputs']}")
    r.note("package", f"render is a producer: delivery {rendered['delivery']}, not a validation pass")
    if r.entries["package"]["implemented"]:
        r.mismatches.append("package: validators.json now marks package implemented; update the skill")
    r.note("package", "mrmaliang.package is implemented: false in validators.json; not run (the skill stops here)")

    print("== blocked: a required tool is missing")
    empty_bin = r.work / "empty-bin"
    empty_bin.mkdir()
    blocked = r.run("blocked", "validate-manuscript", "blocked", env={**r.env, "PATH": str(empty_bin)},
                    **r.gate_paths("validate-manuscript"))
    r.expect_errors(blocked, [("env.pandoc", "Pandoc executable was not found on PATH")])
    r.note("blocked", "environment problem, not a verdict on the manuscript: nothing is revised"
           if blocked["status"] == "blocked" else "expected blocked")
    return 0 if not r.mismatches else 1


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--cli", type=Path, help="the mrmaliang executable (default: next to this Python)")
    parser.add_argument("--work", type=Path, help="an empty or absent directory to keep the rehearsal files in")
    parser.add_argument("--transcript", type=Path, help="write the step-by-step transcript as JSON here")
    parser.add_argument("--block-malaclaw", action="store_true",
                        help="shadow the malaclaw package for every CLI run (for environments that have it)")
    args = parser.parse_args(argv)
    socket.socket.connect = socket.socket.connect_ex = _no_network  # type: ignore[method-assign]
    socket.create_connection = _no_network  # type: ignore[assignment]

    cli = (args.cli or Path(sys.executable).parent / "mrmaliang").absolute()
    if not cli.is_file():
        print(f"no mrmaliang executable at {cli}; pass --cli")
        return 2
    with tempfile.TemporaryDirectory(prefix="mrmaliang-rehearsal-") as tmp:
        work = (args.work or Path(tmp) / "work").absolute()
        if work.exists() and any(work.iterdir()):
            print(f"--work {work} must be empty or absent")
            return 2
        work.mkdir(parents=True, exist_ok=True)
        env = {k: v for k, v in os.environ.items() if k != "MRMALIANG_HOME" and k.upper() not in
               (*PROXY_VARS, "NO_PROXY", "PYTHONPATH")}
        env.update({name: DEAD_PROXY for var in PROXY_VARS for name in (var, var.lower())})
        mode = "not installed"
        if args.block_malaclaw:
            shadow = work / "shadow" / "malaclaw"
            shadow.mkdir(parents=True)
            (shadow / "__init__.py").write_text(SHADOW)
            env["PYTHONPATH"] = str(shadow.parent)
            mode = "shadowed for every CLI run (--block-malaclaw)"
        found = _malaclaw_state(cli, env, shadow if args.block_malaclaw else None)
        if found is not None:
            print(f"MalaClaw is importable by the CLI ({found}); run without it installed or pass --block-malaclaw")
            return 2
        print(f"ok   MalaClaw {mode}; CLI {cli}")
        r = Rehearsal(cli, work, env)
        code = rehearse(r, FakeModel(CANNED))
        for mismatch in r.mismatches:
            print(f"MISMATCH {mismatch}")
        gate_summary = {status: sorted({s["verb"] for s in r.steps if s.get("gate") and s.get("status") == status})
                        for status in ("pass", "fail", "invalid", "blocked", "error")}
        if args.transcript:
            transcript = {"malaclaw": mode, "cli": str(cli), "exit": code, "steps": r.steps,
                          "mismatches": r.mismatches, "gate_summary": gate_summary,
                          "gate_steps": [{"label": s["label"], "verb": s["verb"], "status": s["status"]}
                                         for s in r.steps if s.get("gate")]}
            args.transcript.parent.mkdir(parents=True, exist_ok=True)
            args.transcript.write_text(json.dumps(transcript, indent=1, default=str) + "\n")
        print(f"summary: gates failed {gate_summary['fail']}; gates passed {gate_summary['pass']}; "
              f"blocked {gate_summary['blocked']}")
        print("rehearsal: ok" if code == 0 else f"rehearsal: exit {code}")
        return code


if __name__ == "__main__":
    sys.exit(main())
