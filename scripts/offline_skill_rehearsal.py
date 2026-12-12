"""Offline rehearsal of the research skills in `skills/`, driven only through the `mrmaliang` CLI.

A deterministic fake model plays the author and the reviewer: it copies canned outputs from
`tests/fixtures/rehearsal/` and never calls a model. The rehearsal follows the skills' procedures:

    evidence  doctor, prepare-sources, validate-bundle
    draft     fake author writes a seeded bad draft; validate-manuscript fails, validate-assets passes
    review    validate-claims on an empty ledger lists the obligations; the fake reviewer's ledger covers
              exactly those; validate-claims fails on the reviewer's findings
    revise    fake author fixes the draft; validate-manuscript passes
    review    fresh review of the revision; validate-claims passes
    readiness the four gates rerun into reports/; validate-readiness fails on unverified source identity,
              a synthetic person attests the sources, validate-readiness passes
    package   render is a producer (its delivery is reported, never counted as a pass); package is declared
              but not implemented, so it is not run
    blocked   validate-manuscript with no Pandoc on PATH is blocked (exit 3)

It must run where MalaClaw is not installed (CI's standalone job). With --block-malaclaw it shadows the
`malaclaw` package for every CLI run, for environments where it is installed. Validation needs Pandoc on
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
import subprocess
import sys
import tempfile
from pathlib import Path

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
        self.entries = {entry["command"][1]: entry for entry in manifest["validators"]}
        self.project = work / "project"
        self.runs = work / "runs"
        self.steps: list[dict] = []
        self.mismatches: list[str] = []

    def note(self, label: str, text: str) -> None:
        self.steps.append({"label": label, "note": text})
        print(f"     {label}: {text}")

    def run(self, label: str, verb: str, expect: str, env: dict[str, str] | None = None, **paths: Path) -> dict:
        entry = self.entries[verb]
        if not entry["implemented"]:  # the skills never run an unimplemented entry
            raise AssertionError(f"{verb} is not implemented; the rehearsal must not run it")
        argv = [str(self.cli)]
        for arg in entry["command"][1:]:
            argv.append(str(paths[arg[1:-1]]) if arg.startswith("{") else arg)
        proc = subprocess.run(argv, env=env or self.env, capture_output=True, text=True,
                              timeout=entry["timeout_seconds"])
        status = STATUS.get(proc.returncode, "error")
        report = None
        try:
            report = json.loads(paths["report"].read_text(encoding="utf-8"))
        except (OSError, ValueError):
            pass
        if not isinstance(report, dict) or report.get("status") != status:
            status = "error"  # a missing report or one that disagrees with the exit code is an error
        findings = report.get("findings", []) if isinstance(report, dict) else []
        step = {
            "label": label, "verb": f"mrmaliang.{verb}", "gate": entry["gate"], "exit": proc.returncode,
            "status": status, "expected": expect, "delivery": (report or {}).get("delivery"),
            "errors": [f"{f['id']}: {f['message']}" for f in findings if f.get("severity") == "error"],
            "report": str(paths["report"]),
        }
        self.steps.append(step)
        if status != expect:
            self.mismatches.append(f"{label}: mrmaliang {verb} was {status} (exit {proc.returncode}), expected "
                                   f"{expect}; stderr: {proc.stderr.strip()}")
        kind = "gate" if entry["gate"] else "producer"
        extra = f", delivery {step['delivery']}" if step["delivery"] else ""
        mark = "ok  " if status == expect else "FAIL"
        print(f"{mark} {label}: mrmaliang {verb} [{kind}] exit {proc.returncode} {status}{extra}")
        for error in step["errors"]:
            print(f"       error {error}")
        step["findings"] = findings
        return step

    def gate_paths(self, verb: str, report: Path | None = None) -> dict[str, Path]:
        p = self.project
        base = {"validate-bundle": {"bundle": p / "bundle"},
                "validate-manuscript": {"manuscript": p / "manuscript.md", "bundle": p / "bundle"},
                "validate-claims": {"manuscript": p / "manuscript.md", "claims": p / "claims.jsonl",
                                    "bundle": p / "bundle"},
                "validate-assets": {"manuscript": p / "manuscript.md", "assets": p / "assets"}}[verb]
        return {**base, "report": report or p / "reports" / f"{verb}.json"}

    def discover_obligations(self, label: str) -> set[str]:
        """research-review step 1: validate-claims on an empty ledger lists every obligation."""
        empty = self.runs / f"{label}-empty.jsonl"
        empty.write_text("")
        paths = {**self.gate_paths("validate-claims", self.runs / f"{label}-obligations.json"), "claims": empty}
        step = self.run(f"{label} obligations", "validate-claims", "fail", **paths)
        return {f["claim_ref"] for f in step["findings"]
                if f.get("id") == "claims.coverage" and f.get("severity") == "error" and f.get("claim_ref")}


def _malaclaw_state(cli: Path, env: dict[str, str]) -> str | None:
    """None if MalaClaw cannot be imported by the CLI's interpreter under `env`; otherwise its location."""
    python = cli.parent / "python"
    interpreter = str(python) if python.exists() else sys.executable
    probe = "import malaclaw, sys; sys.stdout.write(str(getattr(malaclaw, '__file__', 'namespace')))"
    proc = subprocess.run([interpreter, "-c", probe], env=env, capture_output=True, text=True, timeout=60)
    if proc.returncode != 0 and "ModuleNotFoundError" in proc.stderr and "malaclaw" in proc.stderr:
        return None
    return proc.stdout or proc.stderr.strip() or "importable"


def rehearse(r: Rehearsal, model: FakeModel) -> int:
    project, runs = r.project, r.runs
    sources = r.work / "sources"
    for path in (project / "reports", runs, sources):
        path.mkdir(parents=True)
    for name in SOURCES:
        shutil.copyfile(FIXTURES / name, sources / name)

    print("== research-evidence")
    if r.run("evidence", "doctor", "pass", report=runs / "doctor.json")["status"] == "blocked":
        print("blocked: a required tool is missing (see doctor above); the rehearsal needs Pandoc on PATH")
        return 3
    prep = r.run("evidence", "prepare-sources", "pass", sources=sources, out_dir=project / "bundle",
                 report=runs / "prepare-sources.json")
    if prep["delivery"] != "complete":
        r.mismatches.append(f"evidence: prepare-sources delivery was {prep['delivery']}, expected complete")
    r.run("evidence", "validate-bundle", "pass", **r.gate_paths("validate-bundle"))

    print("== research-draft (seeded bad draft)")
    r.note("draft", "fake author wrote " + ", ".join(model.act("author", "draft", project)))
    (project / "assets").mkdir()
    r.run("draft", "validate-manuscript", "fail", **r.gate_paths("validate-manuscript"))
    r.run("draft", "validate-assets", "pass", **r.gate_paths("validate-assets"))

    for label, step, expect in (("review-1", "review-1", "fail"), ("review-2", "review-2", "pass")):
        if label == "review-2":
            print("== research-revise")
            r.note("revise", "fake author wrote " + ", ".join(model.act("author", "revise", project)))
            r.run("revise", "validate-manuscript", "pass", **r.gate_paths("validate-manuscript"))
            r.run("revise", "validate-assets", "pass", **r.gate_paths("validate-assets"))
        print(f"== research-review ({label})")
        (project / "claims.jsonl").unlink(missing_ok=True)  # a changed manuscript needs a fresh ledger
        discovered = r.discover_obligations(label)
        assessed = model.obligations("reviewer", step)
        if discovered != assessed:
            r.mismatches.append(f"{label}: the ledger covers {sorted(assessed)}, the gate listed {sorted(discovered)}")
        r.note(label, f"{len(discovered)} obligations discovered; fake reviewer wrote "
               + ", ".join(model.act("reviewer", step, project)))
        r.run(label, "validate-claims", expect, **r.gate_paths("validate-claims"))

    print("== research-readiness")
    for verb in ("validate-bundle", "validate-manuscript", "validate-claims", "validate-assets"):
        r.run("readiness", verb, "pass", **r.gate_paths(verb))
    readiness = {"project": project, "report": project / "reports" / "validate-readiness.json"}
    first = r.run("readiness", "validate-readiness", "fail", **readiness)
    if not any(e.startswith("readiness.citation_identity") for e in first["errors"]):
        r.mismatches.append("readiness: expected the first readiness run to fail on readiness.citation_identity")
    inventory = json.loads((project / "bundle" / "inventory.json").read_text(encoding="utf-8"))
    (project / "attestations.jsonl").write_text("".join(
        json.dumps({"kind": "source", "target": e["key"], "by": "rehearsal-person", "sha": e["sha256"], "at": 0})
        + "\n" for e in inventory))
    r.note("readiness", "a synthetic person attested the source identity of "
           + ", ".join(e["key"] for e in inventory) + " (the skills never do this themselves)")
    r.run("readiness", "validate-readiness", "pass", **readiness)

    print("== research-package")
    rendered = r.run("package", "render", "pass", manuscript=project / "manuscript.md", assets=project / "assets",
                     out_dir=runs / "render-1", report=runs / "render-1.json")
    r.note("package", f"render is a producer: delivery {rendered['delivery']}, not a validation pass")
    if r.entries["package"]["implemented"]:
        r.mismatches.append("package: validators.json now marks package implemented; update the skill")
    r.note("package", "mrmaliang.package is implemented: false in validators.json; not run (the skill stops here)")

    print("== blocked: a required tool is missing")
    empty_bin = r.work / "empty-bin"
    empty_bin.mkdir()
    blocked = r.run("blocked", "validate-manuscript", "blocked", env={**r.env, "PATH": str(empty_bin)},
                    **r.gate_paths("validate-manuscript", runs / "blocked-validate-manuscript.json"))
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
        found = _malaclaw_state(cli, env)
        if found is not None:
            print(f"MalaClaw is importable by the CLI ({found}); run without it installed or pass --block-malaclaw")
            return 2
        print(f"ok   MalaClaw {mode}; CLI {cli}")
        r = Rehearsal(cli, work, env)
        code = rehearse(r, FakeModel(CANNED))
        for mismatch in r.mismatches:
            print(f"MISMATCH {mismatch}")
        summary = {status: [f"{s['label']}: {s['verb']}" for s in r.steps if s.get("status") == status]
                   for status in ("fail", "pass", "blocked")}
        if args.transcript:
            transcript = {"malaclaw": mode, "cli": str(cli), "exit": code, "steps": r.steps,
                          "mismatches": r.mismatches, "summary": summary}
            args.transcript.parent.mkdir(parents=True, exist_ok=True)
            args.transcript.write_text(json.dumps(transcript, indent=1, default=str) + "\n")
        gates = lambda status: sorted({s["verb"] for s in r.steps if s.get("gate") and s.get("status") == status})
        print(f"summary: gates failed {gates('fail')}; gates passed {gates('pass')}; blocked {gates('blocked')}")
        print("rehearsal: ok" if code == 0 else f"rehearsal: exit {code}")
        return code


if __name__ == "__main__":
    sys.exit(main())
