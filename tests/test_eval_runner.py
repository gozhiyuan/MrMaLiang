"""G02-G05: the evaluation runner's live gate. Only the fake CLI and temporary evaluation roots are used."""
import importlib.util
import json
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

import pytest

from malaclaw import procs
from malaclaw.adapters.claude_code import ClaudeCodeAdapter
from malaclaw.home import Home

ROOT = Path(__file__).resolve().parents[2]
FAKE = str(ROOT / "MrMaLiang/tests/fakes/fake_claude.py")
MODEL = "eval-model-a"


def load_runner():
    spec = importlib.util.spec_from_file_location("eval_runner_under_test", ROOT / "MrMaLiang/evaluation/run_case.py")
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


@pytest.fixture
def runner(monkeypatch):
    m = load_runner()
    monkeypatch.setattr(m, "tool_python", lambda _: sys.executable)
    return m


@pytest.fixture
def case():
    manifest = json.loads((ROOT / "MrMaLiang/evaluation/manifest.json").read_text())
    return next(c for c in manifest["cases"] if c["id"] == "conflicting")


def qualified_home(path: Path, model=MODEL, **record) -> Path:
    """A home holding a qualification record as `malaclaw qualify --live` would write it."""
    home = Home(path).ensure()
    adapter = ClaudeCodeAdapter(executable=FAKE, model=model)
    rec = {"status": "supported", "at": time.time(), "probes": {"identity": {"pass": True, "evidence": "x"}},
           **record}
    home.qualification_path.write_text(json.dumps({adapter.config_sha(): rec}))
    return path


def grant(qhome, **over):
    g = {"id": "g1", "case": "conflicting", "arms": ["baseline", "wrapper"], "max_invocations": 1,
         "wall_seconds": 20, "model": MODEL, "claude": FAKE, "home": str(qhome), "token_policy": "record_only"}
    g.update(over)
    return {k: v for k, v in g.items() if v is not None}


@pytest.fixture
def live_root(runner, monkeypatch, case, tmp_path):
    root = tmp_path / "eval"
    root.mkdir()
    monkeypatch.setattr(runner, "HERE", root)
    (root / "manifest.json").write_text(json.dumps({"cases": [case]}))
    monkeypatch.setenv("FAKE_CLAUDE_WRITE", json.dumps({"out/manuscript.md": "# Fake\n"}))
    monkeypatch.delenv("MALACLAW_ALLOW_TEST_QUALIFICATION", raising=False)
    # A live run must not be blocked by the offline guard: it names the fake explicitly.

    def setup(*grants):
        (root / "AUTHORIZATION.json").write_text(json.dumps({"grants": list(grants)}))
        return root
    return setup


def dispatched(root: Path) -> list[dict]:
    out = []
    for p in sorted((root / "runs").glob("*/result.json")) if (root / "runs").exists() else []:
        r = json.loads(p.read_text())
        if r.get("dispatched"):
            out.append(r)
    return out


ARGS = ["conflicting", "baseline", "--maliang", "/unused/maliang", "--live"]


# -- G04: the selected model reaches the baseline command -----------------------------------------------
def test_baseline_passes_selected_model(runner, case, tmp_path):
    env = {**os.environ, "MALIANG_MODEL": MODEL}
    r = runner.run_baseline(case, Path("/unused/maliang"), FAKE, tmp_path / "work", env, 20)
    assert r["command"][r["command"].index("--model") + 1] == MODEL
    assert r["identities"]["model"] == MODEL
    assert {"prompt_sha256", "brief_sha256", "skill_sha256", "bundle_sha256"} <= set(r["identities"])


def test_live_grant_without_model_is_refused(runner, live_root, tmp_path, capsys):
    root = live_root(grant(qualified_home(tmp_path / "h"), model=None))
    assert runner.main(ARGS) == 3
    assert "model" in capsys.readouterr().err and not dispatched(root)


# -- G02: both arms preflight the same qualified home ---------------------------------------------------
@pytest.mark.parametrize("arm", ["baseline", "wrapper"])
def test_missing_qualification_refuses_before_dispatch(runner, live_root, tmp_path, capsys, arm):
    root = live_root(grant(Home(tmp_path / "h").ensure().root))
    assert runner.main(["conflicting", arm, "--maliang", "/unused/maliang", "--live"]) == 3
    err = capsys.readouterr().err
    assert "qualify --live" in err and not dispatched(root)
    assert not (root / "reservations").exists() or not list((root / "reservations").rglob("*.json"))


@pytest.mark.parametrize("record,why", [({"test_only": True}, "test-only"),
                                        ({"status": "unsupported"}, "unsupported")])
def test_test_only_or_unsupported_qualification_refuses(runner, live_root, tmp_path, capsys, record, why):
    root = live_root(grant(qualified_home(tmp_path / "h", **record)))
    assert runner.main(ARGS) == 3
    assert why in capsys.readouterr().err and not dispatched(root)


def test_model_mismatched_qualification_refuses(runner, live_root, tmp_path, capsys):
    root = live_root(grant(qualified_home(tmp_path / "h", model="other-model")))
    assert runner.main(ARGS) == 3
    assert not dispatched(root)


def test_matching_qualification_permits_and_is_recorded(runner, live_root, tmp_path):
    root = live_root(grant(qualified_home(tmp_path / "h")))
    assert runner.main(ARGS) == 0
    [r] = dispatched(root)
    assert r["qualification"]["status"] == "supported" and r["qualification"]["config_sha"]
    assert r["grant"]["id"] == "g1" and r["reservation"]["slot"] == 1
    assert r["identities"]["model"] == MODEL and r["package_versions"]["malaclaw"]


# -- G03: a grant is a durable, exactly-enforced allowance ----------------------------------------------
def test_one_invocation_grant_cannot_be_reused(runner, live_root, tmp_path, capsys):
    root = live_root(grant(qualified_home(tmp_path / "h")))
    assert runner.main(ARGS) == 0
    assert runner.main(ARGS) == 3
    assert "allowance" in capsys.readouterr().err
    assert len(dispatched(root)) == 1


def test_shared_allowance_covers_both_arms(runner, live_root, tmp_path):
    root = live_root(grant(qualified_home(tmp_path / "h")))
    assert runner.main(ARGS) == 0
    assert runner.main(["conflicting", "wrapper", "--maliang", "/unused/maliang", "--live"]) == 3


def test_crashed_reservation_is_not_replenished_and_blocks(runner, live_root, tmp_path, capsys):
    root = live_root(grant(qualified_home(tmp_path / "h"), max_invocations=3))
    slot = root / "reservations" / "g1" / "1.json"
    slot.parent.mkdir(parents=True)
    slot.write_text(json.dumps({"status": "reserved", "pid": 999999}))  # a runner that died mid-dispatch
    assert runner.main(ARGS) == 3
    assert "unresolved" in capsys.readouterr().err and not dispatched(root)


@pytest.mark.parametrize("bad", [{"max_invocations": 0}, {"max_invocations": "1"}, {"max_invocations": True},
                                 {"max_invocations": None}, {"wall_seconds": None}, {"wall_seconds": -5},
                                 {"token_policy": None}, {"token_policy": "max_tokens:5000"},
                                 {"max_tokens": 5000}, {"id": None}, {"home": None}])
def test_invalid_or_unsupported_grant_fields_are_refused(runner, live_root, tmp_path, capsys, bad):
    root = live_root(grant(qualified_home(tmp_path / "h"), **bad))
    assert runner.main(ARGS) == 3
    assert not dispatched(root)


def test_settled_reservation_no_longer_blocks(runner, live_root, tmp_path):
    root = live_root(grant(qualified_home(tmp_path / "h"), max_invocations=2))
    slot = root / "reservations" / "g1" / "1.json"
    slot.parent.mkdir(parents=True)
    slot.write_text(json.dumps({"status": "reserved"}))
    assert runner.main(["settle", "g1/1", "--by", "operator"]) == 0
    assert json.loads(slot.read_text())["status"] == "settled"
    assert runner.main(ARGS) == 0
    assert json.loads((root / "reservations/g1/2.json").read_text())["status"] == "completed"


# -- G05: the baseline honours its own bounded-run contract ---------------------------------------------
def worker(tmp_path, pidfile, stubborn=False):
    child = ("import signal,time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(60)" if stubborn
             else "import time; time.sleep(60)")
    script = tmp_path / "fake-worker.py"
    script.write_text("#!/usr/bin/env python3\nimport subprocess,sys,time\nfrom pathlib import Path\n"
                      "if sys.argv[1:] == ['--version']: print('0'); sys.exit(0)\n"
                      "Path('out').mkdir(exist_ok=True); Path('out/manuscript.md').write_text('# partial')\n"
                      f"p=subprocess.Popen([sys.executable,'-c',{child!r}])\n"
                      f"Path({str(pidfile)!r}).write_text(str(p.pid))\ntime.sleep(60)\n")
    script.chmod(0o755)
    return str(script)


def gone(pid, timeout=10):
    deadline = time.time() + timeout
    while time.time() < deadline:
        st = procs._ps(pid, "stat")
        if st is None or st.startswith("Z"):
            return True
        time.sleep(0.1)
    return False


@pytest.mark.parametrize("stubborn", [False, True])
def test_baseline_timeout_stops_descendants_and_keeps_partial(runner, case, tmp_path, stubborn):
    pidfile = tmp_path / "d.pid"
    try:
        r = runner.run_baseline(case, Path("/unused"), worker(tmp_path, pidfile, stubborn), tmp_path / "work",
                                dict(os.environ), 2)
        assert r["exit_code"] == "timeout"
        assert gone(int(pidfile.read_text()))
        assert r["cleanup"] == "confirmed"
        assert (tmp_path / "work/out/manuscript.md").read_text() == "# partial"
        assert r["usage"]["complete"] is False
    finally:
        if pidfile.exists():
            try:
                os.kill(int(pidfile.read_text()), signal.SIGKILL)
            except ProcessLookupError:
                pass


def test_baseline_interruption_stops_descendants(case, tmp_path):
    pidfile = tmp_path / "d.pid"
    script = worker(tmp_path, pidfile, stubborn=True)
    result = tmp_path / "result.json"
    driver = (
        "import importlib.util, json, os, sys; from pathlib import Path\n"
        f"spec = importlib.util.spec_from_file_location('r', {str(ROOT / 'MrMaLiang/evaluation/run_case.py')!r})\n"
        "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)\n"
        "m.tool_python = lambda _: sys.executable\n"
        f"case = json.loads({json.dumps(json.dumps(case))})\n"
        f"r = m.run_baseline(case, Path('/unused'), {script!r}, Path({str(tmp_path / 'work')!r}), dict(os.environ), 60)\n"
        f"Path({str(result)!r}).write_text(json.dumps(r))\n")
    d = subprocess.Popen([sys.executable, "-c", driver], env={**os.environ})
    try:
        deadline = time.time() + 30
        while not pidfile.exists() and time.time() < deadline:
            time.sleep(0.1)
        os.kill(d.pid, signal.SIGINT)
        d.wait(timeout=30)
        r = json.loads(result.read_text())
        assert r["exit_code"] == "interrupted" and r["cleanup"] == "confirmed"
        assert gone(int(pidfile.read_text()))
    finally:
        d.kill()
        if pidfile.exists():
            try:
                os.kill(int(pidfile.read_text()), signal.SIGKILL)
            except ProcessLookupError:
                pass


def test_unconfirmed_cleanup_marks_reservation_unresolved(runner, live_root, tmp_path, monkeypatch, capsys):
    root = live_root(grant(qualified_home(tmp_path / "h"), max_invocations=2))
    monkeypatch.setattr(runner, "group_gone", lambda pgid, timeout=5.0: False)
    assert runner.main(ARGS) == 4
    assert json.loads((root / "reservations/g1/1.json").read_text())["status"] == "unresolved"
    assert runner.main(ARGS) == 3  # an unresolved worker prevents another authorised dispatch
    assert "unresolved" in capsys.readouterr().err


@pytest.mark.parametrize("model", [None, MODEL])
def test_fake_run_preflights_its_own_test_qualification(runner, case, tmp_path, monkeypatch, model):
    root = tmp_path / "eval"
    root.mkdir()
    monkeypatch.setattr(runner, "HERE", root)
    (root / "manifest.json").write_text(json.dumps({"cases": [case]}))
    monkeypatch.setenv("FAKE_CLAUDE_WRITE", json.dumps({"out/manuscript.md": "# Fake\n"}))
    if model:
        monkeypatch.setenv("MALIANG_MODEL", model)
    else:
        monkeypatch.delenv("MALIANG_MODEL", raising=False)
    assert runner.main(["conflicting", "baseline", "--maliang", "/unused", "--fake", FAKE]) == 0
    [r] = dispatched(root)
    assert r["qualification"]["test_only"] is True and r["model"] == model
    assert not (root / "reservations").exists()  # fake runs never touch the live allowance ledger
