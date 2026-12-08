"""scripts/seam_equivalence.py only ever removes the private directory it created."""

import importlib.util
import json
import tempfile
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent.parent / "scripts" / "seam_equivalence.py"


def _script():
    spec = importlib.util.spec_from_file_location("seam_equivalence", SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _populated(d: Path) -> Path:
    (d / "nested").mkdir(parents=True)
    (d / "keep.txt").write_text("mine")
    (d / "nested" / "also.txt").write_text("mine too")
    return d


def _contents(d: Path) -> dict:
    return {str(p.relative_to(d)): p.read_text() if p.is_file() else None for p in sorted(d.rglob("*"))}


def test_existing_directories_and_contents_are_preserved(tmp_path, monkeypatch):
    mod = _script()
    existing = _populated(tmp_path / "existing")
    scratch = _populated(tmp_path / "tmp")
    before, scratch_before = _contents(existing), _contents(scratch)
    monkeypatch.setattr(tempfile, "tempdir", str(scratch))
    report = tmp_path / "r.json"

    # A non-empty --work directory, a directory as the report path and the old `run WORK OUT` form are
    # refused before anything runs.
    assert mod.main(["run", str(report), "--work", str(existing)]) == 2
    assert mod.main(["run", str(existing)]) == 2
    assert mod.main(["run", str(existing), str(report)]) == 2
    assert _contents(existing) == before and not report.exists()

    # Default: a private directory under the temp root, removed afterwards; nothing else there changes.
    assert mod.main(["run", str(report)]) == 0
    assert _contents(scratch) == scratch_before
    assert json.loads(report.read_text())["cases"] and str(scratch) not in report.read_text()

    # --work that does not exist is created and removed; an empty one is kept, and left empty.
    absent, empty = tmp_path / "absent", tmp_path / "empty"
    empty.mkdir()
    for work, name in ((absent, "a.json"), (empty, "e.json")):
        assert mod.main(["run", str(tmp_path / name), "--work", str(work)]) == 0
    assert not absent.exists() and empty.is_dir() and not any(empty.iterdir())
    # The same --work path gives the same results, input digests included.
    assert mod.main(["run", str(tmp_path / "a2.json"), "--work", str(absent)]) == 0
    assert mod.main(["compare", str(tmp_path / "a.json"), str(tmp_path / "a2.json")]) == 0
    assert _contents(existing) == before
