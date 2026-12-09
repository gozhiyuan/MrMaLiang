"""The MalaClaw seam: deterministic modules run without MalaClaw, and the native path still fits them."""

import dataclasses
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def test_deterministic_modules_run_without_malaclaw():
    r = subprocess.run([sys.executable, str(ROOT / "scripts" / "standalone_check.py"), "--block"],
                       capture_output=True, text=True, timeout=300)
    assert r.returncode == 0, r.stdout + r.stderr
    assert "malaclaw never loaded" in r.stdout


def test_local_paths_match_malaclaw_home_layout(tmp_path):
    from malaclaw.home import Home

    from mrmaliang.paths import LocalPaths

    home, local = Home(tmp_path), LocalPaths(tmp_path)
    for attr in ("root", "tools_path", "exports"):
        assert getattr(local, attr) == getattr(home, attr), attr


def test_local_validation_carries_every_field_malaclaw_reads():
    from malaclaw.jobs import Validation as Native

    from mrmaliang.results import Validation

    local = {f.name: f.default for f in dataclasses.fields(Validation)}
    native = {f.name: f.default for f in dataclasses.fields(Native)}
    assert local.keys() == native.keys()
    assert local["partial"] == native["partial"] is False
