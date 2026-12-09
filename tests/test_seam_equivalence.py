"""scripts/seam_equivalence.py deletes only the private directory it made; caller paths are never deleted."""

import importlib.util
import json
import tempfile
import threading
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

    # A directory as the report path and the old `run WORK OUT` form are refused before anything runs.
    assert mod.main(["run", str(existing)]) == 2
    assert mod.main(["run", str(existing), str(report)]) == 2
    assert _contents(existing) == before and not report.exists()

    # Default: a private directory under the temp root, removed afterwards; nothing else there changes.
    assert mod.main(["run", str(report)]) == 0
    assert _contents(scratch) == scratch_before
    assert json.loads(report.read_text())["cases"] and str(scratch) not in report.read_text()

    # --work: the private directory goes inside it; the caller's directory and files stay, and so does a
    # directory --work created.
    absent = tmp_path / "absent"
    assert mod.main(["run", str(tmp_path / "e.json"), "--work", str(existing)]) == 0
    assert mod.main(["run", str(tmp_path / "a.json"), "--work", str(absent)]) == 0
    assert _contents(existing) == before
    assert absent.is_dir() and not any(absent.iterdir())
    # Different private directories, same results, input digests included.
    assert mod.main(["compare", str(tmp_path / "a.json"), str(tmp_path / "e.json")]) == 0
    assert mod.main(["compare", str(tmp_path / "a.json"), str(report)]) == 0


def test_files_written_into_the_work_directory_during_a_run_survive(tmp_path, monkeypatch):
    mod = _script()
    work = tmp_path / "work"
    work.mkdir()
    started, written = threading.Event(), threading.Event()
    real_run = mod._run

    def slow_run(private):
        started.set()
        assert written.wait(30)  # another writer adds a file to the caller's directory mid-run
        return real_run(private)

    def writer():
        assert started.wait(30)
        (work / "other-process.txt").write_text("not yours")
        (work / "other-dir").mkdir()
        (work / "other-dir" / "f.txt").write_text("not yours either")
        written.set()

    monkeypatch.setattr(mod, "_run", slow_run)
    t = threading.Thread(target=writer)
    t.start()
    assert mod.main(["run", str(tmp_path / "r.json"), "--work", str(work)]) == 0
    t.join(30)
    assert _contents(work) == {"other-dir": None, "other-dir/f.txt": "not yours either",
                               "other-process.txt": "not yours"}
